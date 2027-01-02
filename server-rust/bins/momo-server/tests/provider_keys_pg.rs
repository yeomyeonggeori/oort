//! #8099 (ADR-0135 증보 2027-01-02 KR8 · KR9) — the team's AI keys as one list, through the real routes, the real seal door of
//! the worker and a company that is none.
//!
//! `#[ignore]`: needs a real Postgres, same harness as `settings_conformance_pg.rs`.
//!
//! | test | what turns it red |
//! |---|---|
//! | `one_list_one_key_at_a_time` | the order kept with the position; an id that stays over a new key; the key in an answer |
//! | `a_new_model_is_news_and_a_lost_one_is_told` | `baseline`; a list read in part taken for the whole |
//! | `what_is_said_of_the_companies_follows_the_list` | `first_key_in_tx`; every slot among the summaries of `recipients.rs` |
//! | `an_agent_may_be_kept_to_its_model` | `model_only` in `PROFILE_COLS` |
//! | `a_list_that_changed_is_not_written_over` | `is_the_list` in the door or in `set_order`; the order written apart from the key |
//! | `an_older_app_keeps_the_order_and_cannot_spoil_a_key` | `settle_list` without a change; the refusal of a key whose shape it cannot say |
//! | `a_key_taken_out_leaves_no_row_pointing_at_it` | the move of the rows of 「기본 AI」 in `settle_list` |
//! | `a_backup_that_is_all_there_is_is_asked_about` | `listed` in `recipients.rs`; `reply_unread` |
//! | `a_model_the_keys_have_may_be_picked_where_nobody_narrowed` | `team_keys` in `allowed_agent_models`; `kept` in `profile_may_hold` |
//! | `nobody_but_the_operator` | `require_instance_operator` |
//! | `closed_it_reads_nothing_by_itself` | the look at the switch in `check` |

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use common::{serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_provider_probe::{
    ProbeCredential, ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe,
};
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const MASTER: &str = "provider-keys-conformance-master";
const CLAUDE: &str = "https://api.anthropic.com/v1";

/// What a key's company says of it: a status, the models, and whether there are more of them.
#[derive(Clone)]
struct Says(u16, Vec<&'static str>, bool);

#[derive(Default)]
struct Companies {
    says: Mutex<HashMap<String, Says>>,
    asked: Mutex<Vec<(String, &'static str)>>,
}

#[async_trait::async_trait]
impl ProviderProbe for Companies {
    async fn probe(&self, target: &ProbeTarget) -> ProbeReport {
        let (kind, key) = match &target.credential {
            ProbeCredential::Bearer(key) => ("bearer", key),
            ProbeCredential::AnthropicKey(key) => ("anthropic", key),
        };
        let mut asked = self.asked.lock().unwrap();
        asked.push((target.base_url.clone(), kind));
        let says = self.says.lock().unwrap();
        let Says(status, models, more) = says.get(key).cloned().unwrap_or(Says(401, vec![], false));
        let outcome = match status {
            200 => ProbeOutcome::Ok,
            401 | 403 => ProbeOutcome::Rejected,
            // (the real one reads a word of the balance in the body of a 400)
            400 | 402 => ProbeOutcome::NoCredit,
            429 => ProbeOutcome::RateLimited,
            0 => ProbeOutcome::Unreachable,
            _ => ProbeOutcome::Unknown,
        };
        ProbeReport {
            outcome,
            reason: None,
            method: ProbeMethod::Models,
            http_status: (status > 0).then_some(status),
            latency_ms: 1,
            model_count: None,
            model_ids: (status == 200).then(|| models.iter().map(|id| id.to_string()).collect()),
            model_ids_truncated: more,
            rate_limit: None,
            retry_after_seconds: None,
            credit: None,
            account_credit: None,
            account_credit_needs_management_key: false,
        }
    }
}

struct Place {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    token: String,
    other: String,
    workspace: Uuid,
    world: Arc<Companies>,
    keys: Mutex<Vec<String>>,
}

async fn owner(su: &PgPool, hint: &str) -> (Uuid, String) {
    let (workspace, member) = (Uuid::new_v4(), Uuid::new_v4());
    let email = format!("{member}@keys.test");
    for statement in [
        "INSERT INTO workspace (id, slug, name) SELECT $1, $5 || $1::text, $5 WHERE $2::uuid IS NOT NULL AND $3 <> $4",
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         SELECT $2, $1, 'human', $5, $2::text WHERE $3 <> $4",
        "INSERT INTO workspace_membership (workspace_id, member_id, role) SELECT $1, $2, 'owner' WHERE $3 <> $4 AND $5 <> ''",
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         SELECT $2, $1, $3, true, momo_password_hash($4) WHERE $5 <> ''",
    ] {
        sqlx::query(statement)
            .bind(workspace)
            .bind(member)
            .bind(&email)
            .bind(TEST_PASSWORD)
            .bind(hint)
            .execute(su)
            .await
            .expect("an owner");
    }
    (workspace, email)
}

async fn place(relay: bool) -> Place {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
        "provider_key_state",
        "provider_model_seen",
    ] {
        let empty = format!("DELETE FROM {table}");
        sqlx::query(&empty).execute(&su).await.unwrap();
    }
    sqlx::query("UPDATE ai_consent_installation SET started_at = NULL")
        .execute(&su)
        .await
        .unwrap();
    let (workspace, email) = owner(&su, "keys").await;
    let (elsewhere, stranger) = owner(&su, "else").await;
    let world = Arc::new(Companies::default());
    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: momo_settings::ProviderConfig::default(),
        platform_admin_emails: vec![email.clone()],
        environment: "local".to_string(),
    })
    .with_key_relay(relay)
    .with_ai_consent(momo_server::config::AiConsentSettings {
        enabled: true,
        ..Default::default()
    })
    .with_provider_probe(world.clone());
    let base = serve_state(common::with_real_worker_sealer(state, Some(MASTER)).await).await;
    let http = reqwest::Client::new();
    let token = common::login(&http, &base, workspace, &email).await;
    let other = common::login(&http, &base, elsewhere, &stranger).await;
    Place {
        su,
        base,
        http,
        token,
        other,
        workspace,
        world,
        keys: Mutex::default(),
    }
}

impl Place {
    /// A key made up now, and what its company will say of it.
    fn key(&self, says: Says) -> String {
        let key = format!("team-{}", Uuid::new_v4().simple());
        self.world.says.lock().unwrap().insert(key.clone(), says);
        self.keys.lock().unwrap().push(key.clone());
        key
    }

    fn says(&self, key: &str, says: Says) {
        self.world.says.lock().unwrap().insert(key.into(), says);
    }

    fn asked(&self) -> Vec<(String, &'static str)> {
        std::mem::take(&mut self.world.asked.lock().unwrap())
    }

    async fn calls(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        self.calls_as(&self.token, method, path, body).await
    }

    async fn calls_as(
        &self,
        token: &str,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
        let request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(token);
        let request = match &body {
            Some(body) => request.json(body),
            None => request,
        };
        let answer = request.send().await.unwrap();
        let status = answer.status().as_u16();
        let text = answer.text().await.unwrap();
        for key in self.keys.lock().unwrap().iter() {
            assert!(
                !text.contains(key.as_str()),
                "a key is in the answer to {path}"
            );
        }
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// An agent of the team that nobody pinned, in a channel with the operator.
    async fn agent_in_a_room(&self, model: &str) -> (Uuid, Uuid) {
        let (agent, room) = (Uuid::new_v4(), Uuid::new_v4());
        for statement in [
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             SELECT $1, $2, 'agent', 'one', 'a' || replace($1::text, '-', '') WHERE $3 <> $1 AND $4 <> ''",
            "INSERT INTO workspace_membership (workspace_id, member_id, role) SELECT $2, $1, 'member' WHERE $3 <> $1 AND $4 <> ''",
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id) \
             SELECT $1, $2, $4, 'https://gateway.invalid/v1', member_id FROM human WHERE workspace_id = $2 AND $3 <> $1",
            "INSERT INTO channel (id, workspace_id, kind, name) SELECT $3, $2, 'public', $3::text WHERE $3 <> $1 AND $4 <> ''",
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) SELECT $3, $2, 0 WHERE $3 <> $1 AND $4 <> ''",
            "INSERT INTO membership (workspace_id, channel_id, member_id) \
             SELECT $2, $3, id FROM member WHERE workspace_id = $2 AND (kind = 'human' OR id = $1) AND $4 <> ''",
        ] {
            sqlx::query(statement)
                .bind(agent)
                .bind(self.workspace)
                .bind(room)
                .bind(model)
                .execute(&self.su)
                .await
                .expect(statement);
        }
        (agent, room)
    }

    /// One statement about this workspace, in it.
    async fn in_it(&self, statement: &'static str) {
        let ws = self.workspace;
        momo_db::with_tenant_tx(&self.su, ws, move |conn| {
            Box::pin(async move {
                sqlx::query(statement).bind(ws).execute(conn).await?;
                Ok(())
            })
        })
        .await
        .expect(statement);
    }

    async fn asks(&self, agent: Uuid, room: Uuid) -> (u16, Value) {
        let body = format!("@a{} 오늘 정한 것 정리해 줘", agent.simple());
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": body});
        let path = format!("/v1/workspaces/{}/channels/{room}/messages", self.workspace);
        self.calls("POST", &path, Some(body)).await
    }

    /// What was handed to this agent, oldest first.
    async fn jobs(&self, agent: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT payload FROM outbox WHERE kind = 'agent_job' AND workspace_id = $1 \
                AND lower(payload->>'agent_member_id') = $2 ORDER BY id",
        )
        .bind(self.workspace)
        .bind(agent.to_string())
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    async fn list(&self) -> Value {
        let (status, list) = self.calls("GET", "/v1/provider/keys", None).await;
        assert_eq!(status, 200, "{list}");
        list
    }

    async fn adds(&self, company: &str, key: &str) -> Value {
        let body = json!({"company": company, "key": key});
        let (status, list) = self.calls("POST", "/v1/provider/keys", Some(body)).await;
        assert_eq!(status, 201, "{list}");
        list
    }
}

/// (company, status, in use) of each key, in order.
fn rows(list: &Value) -> Vec<(String, String, bool)> {
    let keys = list["keys"].as_array().unwrap().iter();
    keys.map(|key| {
        (
            key["company"].as_str().unwrap().to_string(),
            key["status"].as_str().unwrap().to_string(),
            key["inUse"].as_bool().unwrap(),
        )
    })
    .collect()
}

fn row(company: &str, status: &str, in_use: bool) -> (String, String, bool) {
    (company.to_string(), status.to_string(), in_use)
}

fn ids(list: &Value) -> Vec<String> {
    let keys = list["keys"].as_array().unwrap().iter();
    keys.map(|key| key["id"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn one_list_one_key_at_a_time() {
    let place = place(true).await;
    assert_eq!(rows(&place.list().await), []);

    // The server knows where the company is, and asks with the key as that company takes it — a backup's too.
    let openai = place.key(Says(200, vec!["gpt-6.2-sol", "whisper-1"], false));
    let claude = place.key(Says(401, vec![], false));
    let list = place.adds("openai", &openai).await;
    assert_eq!(rows(&list), [row("openai", "ok", true)]);
    assert_eq!(list["changedKeyId"], list["keys"][0]["id"]);
    assert_eq!(list["models"][0]["label"], "GPT-6.2 Sol");
    assert_eq!(
        list["models"].as_array().unwrap().len(),
        1,
        "one of them draws no words"
    );
    let list = place.adds("anthropic", &claude).await;
    assert_eq!(
        rows(&list),
        [
            row("openai", "ok", true),
            row("anthropic", "rejected", false)
        ]
    );
    assert_eq!(list["attention"][0]["kind"], "key_rejected");
    assert_eq!(list["keys"][1]["format"], "anthropic");
    assert_eq!(list["keys"][1]["last4"], json!(claude[claude.len() - 4..]));
    assert_eq!(
        place.asked(),
        [
            ("https://api.openai.com/v1".to_string(), "bearer"),
            (CLAUDE.to_string(), "anthropic")
        ]
    );

    // Another key in the same place: another id, and nothing of what was known of the old one.
    let good = place.key(Says(
        200,
        vec!["claude-opus-5-6", "claude-sonnet-5-6"],
        false,
    ));
    let before = ids(&list);
    let path = format!("/v1/provider/keys/{}", before[1]);
    let (status, list) = place.calls("PUT", &path, Some(json!({"key": good}))).await;
    assert_eq!(status, 200, "{list}");
    assert_eq!(
        rows(&list),
        [row("openai", "ok", true), row("anthropic", "ok", false)]
    );
    assert_eq!(ids(&list)[0], before[0]);
    assert_ne!(ids(&list)[1], before[1]);
    assert_eq!(list["attention"], json!([]));
    assert_eq!(
        place
            .calls("PUT", &path, Some(json!({"key": good})))
            .await
            .0,
        404
    );

    // The order changes and no key is typed; the positions stay, which pins and 「기본 AI」 go by.
    let now = ids(&list);
    let turned = json!({"keyIds": [now[1], now[0]]});
    let (status, list) = place
        .calls("PUT", "/v1/provider/keys/order", Some(turned))
        .await;
    assert_eq!(status, 200, "{list}");
    assert_eq!(
        rows(&list),
        [row("anthropic", "ok", true), row("openai", "ok", false)]
    );
    assert_eq!(list["keys"][0]["linkPosition"], 1);
    for stale in [
        json!([now[0]]),
        json!([now[0], now[0]]),
        json!([now[0], Uuid::new_v4()]),
    ] {
        let body = json!({"keyIds": stale});
        let (status, answer) = place
            .calls("PUT", "/v1/provider/keys/order", Some(body))
            .await;
        assert_eq!(
            (status, &answer["error"]["code"]),
            (409, &json!("provider_key_order_stale"))
        );
    }
    // …and a new one for the first stays first.
    let newer = place.key(Says(200, vec!["claude-opus-5-6"], false));
    let path = format!("/v1/provider/keys/{}", now[1]);
    let (_, list) = place.calls("PUT", &path, Some(json!({"key": newer}))).await;
    assert_eq!(
        rows(&list),
        [row("anthropic", "ok", true), row("openai", "ok", false)]
    );

    // What 「기본 AI」 says goes by the list, whatever position its row was picked at.
    let picked = json!({"teamAgent": {"source": "team_link", "linkPosition": 0, "modelId": "claude-opus-5-6"}});
    let (status, answer) = place
        .calls("PUT", "/v1/provider/default-ai", Some(picked))
        .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        answer["teamAgent"]["linkPosition"], 1,
        "where that model is: {answer}"
    );
    assert_eq!(answer["teamAgent"]["linkResolved"], true);

    // The old routes show the same keys.
    let (_, chain) = place.calls("GET", "/v1/provider/link/chain", None).await;
    assert_eq!(chain["entries"].as_array().unwrap().len(), 2, "{chain}");

    // The first position can go and the rest stays; the next one added takes it, and is asked last.
    let path = format!("/v1/provider/keys/{}", now[0]);
    let (status, list) = place.calls("DELETE", &path, None).await;
    assert_eq!(status, 200, "{list}");
    assert_eq!(rows(&list), [row("anthropic", "ok", true)]);
    let broke = place.key(Says(400, vec![], false));
    let list = place.adds("openrouter", &broke).await;
    assert_eq!(
        rows(&list),
        [
            row("anthropic", "ok", true),
            row("openrouter", "no_credit", false)
        ]
    );
    assert_eq!(list["keys"][1]["linkPosition"], 0);
    // A number alone says nothing of the key.
    place.says(&broke, Says(402, vec![], false));
    let path = format!("/v1/provider/keys/{}", ids(&list)[1]);
    let (_, list) = place.calls("PUT", &path, Some(json!({"key": broke}))).await;
    assert_eq!(rows(&list)[1], row("openrouter", "unknown", false));
    // Too short a key to show four of.
    let (_, list) = place
        .calls(
            "PUT",
            &format!("/v1/provider/keys/{}", ids(&list)[1]),
            Some(json!({"key": &Uuid::new_v4().simple().to_string()[..7]})),
        )
        .await;
    assert_eq!(list["keys"][1]["last4"], Value::Null, "{list}");
    let last = ids(&list);
    for id in last {
        let (status, _) = place
            .calls("DELETE", &format!("/v1/provider/keys/{id}"), None)
            .await;
        assert_eq!(status, 200);
    }
    assert_eq!(rows(&place.list().await), []);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM provider_key_state")
        .fetch_one(&place.su)
        .await
        .unwrap();
    assert_eq!(left, 0, "nothing is kept of a key that is gone");

    let any = Uuid::new_v4().to_string();
    let refused = [
        json!({"company": "nobody", "key": any}),
        json!({"company": "openai", "key": " "}),
        json!({"company": "openai", "key": any, "baseUrl": CLAUDE}),
        json!({"company": "other", "key": any}),
        json!({"company": "other", "key": any, "baseUrl": "http://169.254.169.254/v1"}),
    ];
    for body in refused {
        let (status, answer) = place.calls("POST", "/v1/provider/keys", Some(body)).await;
        assert_eq!(status, 400, "{answer}");
    }
    let keys = place.keys.lock().unwrap().clone();
    for key in keys {
        let found: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM audit_log a WHERE a::text LIKE $1) \
                  + (SELECT count(*) FROM provider_model_seen s WHERE s::text LIKE $1)",
        )
        .bind(format!("%{key}%"))
        .fetch_one(&place.su)
        .await
        .unwrap();
        assert_eq!(found, 0);
    }
}

/// Two people at the list at once: the door looks at it under its lock.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_list_that_changed_is_not_written_over() {
    let place = place(true).await;
    let key = || place.key(Says(200, vec![], false));
    // Everybody adds the first key at the same moment, and none is lost: one is written, or the list was another by then.
    let (one, two, three) = (key(), key(), key());
    let add = async |key: &str| {
        let body = json!({"company": "openai", "key": key});
        place.calls("POST", "/v1/provider/keys", Some(body)).await
    };
    let answers = tokio::join!(add(&one), add(&two), add(&three));
    let answers = [answers.0, answers.1, answers.2];
    let written = answers.iter().filter(|(status, _)| *status == 201).count();
    for (status, answer) in &answers {
        assert!(
            *status == 201
                || (*status, &answer["error"]["code"])
                    == (409, &json!("credential_revision_mismatch")),
            "{status} {answer}"
        );
    }
    assert_eq!(
        place.list().await["keys"].as_array().unwrap().len(),
        written
    );

    // The first key is replaced by an older app between what a screen saw and what it asks. The row is held until the
    // newer one has read the list and waits at the door.
    place.adds("openai", &key()).await;
    let seen = ids(&place.list().await);
    let mut held = place.su.begin().await.unwrap();
    momo_settings::key_relay::lock_list(&mut held)
        .await
        .unwrap();
    let path = format!("/v1/provider/keys/{}", seen[0]);
    let removes = place.calls("DELETE", &path, None);
    let turned: Vec<&String> = seen.iter().rev().collect();
    let turns = place.calls(
        "PUT",
        "/v1/provider/keys/order",
        Some(json!({"keyIds": turned})),
    );
    let changes = async {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        sqlx::query("UPDATE provider_link SET credential_id = gen_random_uuid()")
            .execute(&mut *held)
            .await
            .unwrap();
        held.commit().await.unwrap();
    };
    let (removed, turned, ()) = tokio::join!(removes, turns, changes);
    assert_eq!(
        (removed.0, &removed.1["error"]["code"]),
        (409, &json!("credential_revision_mismatch"))
    );
    assert_eq!(
        (turned.0, &turned.1["error"]["code"]),
        (409, &json!("provider_key_order_stale"))
    );
    assert_eq!(
        place.list().await["keys"].as_array().unwrap().len(),
        seen.len()
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_older_app_keeps_the_order_and_cannot_spoil_a_key() {
    let place = place(true).await;
    let key = || place.key(Says(200, vec!["gpt-6.2-sol"], false));
    place.adds("openai", &key()).await;
    place.adds("anthropic", &key()).await;
    let list = place.adds("openrouter", &key()).await;
    let [first, second, third] = <[String; 3]>::try_from(ids(&list)).unwrap();
    let turned = Some(json!({"keyIds": [second, first, third]}));
    place.calls("PUT", "/v1/provider/keys/order", turned).await;

    // Another key for the first position, the older way: where it stood, and nothing known of it.
    let body = json!({"baseUrl": "https://api.openai.com/v1", "bearer": key()});
    let (status, answer) = place.calls("PUT", "/v1/provider/link", Some(body)).await;
    assert_eq!(status, 200, "{answer}");
    let list = place.list().await;
    assert_eq!(
        rows(&list),
        [
            row("anthropic", "ok", true),
            row("openai", "unknown", false),
            row("openrouter", "ok", false)
        ]
    );
    assert_ne!(ids(&list)[1], first);
    assert_eq!(list["keys"][1]["modelsReadAtMs"], Value::Null);

    // It has no word for the shape of a key: a new one over Anthropic's would be one nobody can use.
    let chain = |first: Value, second: Value| {
        let mut one = json!({"position": 1, "baseUrl": CLAUDE});
        let mut two = json!({"position": 2, "baseUrl": "https://openrouter.ai/api/v1"});
        for (entry, bearer) in [(&mut one, first), (&mut two, second)] {
            if !bearer.is_null() {
                entry["bearer"] = bearer;
            }
        }
        Some(json!({"entries": [one, two]}))
    };
    let (status, answer) = place
        .calls(
            "PUT",
            "/v1/provider/link/chain",
            chain(json!(key()), Value::Null),
        )
        .await;
    assert_eq!(
        (status, &answer["error"]["code"]),
        (409, &json!("provider_key_format_unsupported"))
    );
    assert_eq!(ids(&place.list().await), ids(&list), "nothing was written");
    let (status, answer) = place
        .calls(
            "PUT",
            "/v1/provider/link/chain",
            chain(Value::Null, json!(key())),
        )
        .await;
    assert_eq!(status, 200, "{answer}");
    let after = place.list().await;
    assert_eq!(after["keys"][0]["format"], "anthropic");
    assert_eq!(ids(&after)[..2], ids(&list)[..2]);
    assert_eq!(after["keys"][2]["company"], "openrouter");
}

/// While the switch is off it is the row's position that says who answers, so none may point at nothing.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_key_taken_out_leaves_no_row_pointing_at_it() {
    let place = place(false).await;
    let key = || place.key(Says(200, vec![], false));
    place.adds("openai", &key()).await;
    place.adds("anthropic", &key()).await;
    let list = place.adds("openrouter", &key()).await;
    let [first, second, third] = <[String; 3]>::try_from(ids(&list)).unwrap();
    let on = |position: i32| json!({"source": "team_link", "linkPosition": position, "modelId": "claude-opus-5-6"});
    let body = json!({"teamAgent": on(1), "summary": on(2)});
    let (status, answer) = place
        .calls("PUT", "/v1/provider/default-ai", Some(body))
        .await;
    assert_eq!(status, 200, "{answer}");
    let used = place.list().await;
    assert_eq!(
        used["keys"][1]["inUse"], true,
        "the older rule takes the row's: {used}"
    );
    let turned = Some(json!({"keyIds": [third, first, second]}));
    place.calls("PUT", "/v1/provider/keys/order", turned).await;
    place
        .calls("DELETE", &format!("/v1/provider/keys/{second}"), None)
        .await;
    let (_, rows) = place.calls("GET", "/v1/provider/default-ai", None).await;
    for role in ["teamAgent", "summary"] {
        assert_eq!(
            rows[role]["linkPosition"], 2,
            "the first of the list: {rows}"
        );
        assert_eq!(rows[role]["linkResolved"], true, "{rows}");
        assert_eq!(
            rows[role]["modelId"], "claude-opus-5-6",
            "what was picked stays"
        );
    }
}

/// The first position is empty and the server's own key is there, which is not used while one of the team's is: a person is
/// asked for their leave for the company that will read it, and nothing goes without.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_backup_that_is_all_there_is_is_asked_about() {
    let place = place(true).await;
    let claude = place.key(Says(200, vec![], false));
    let openai = place.key(Says(200, vec![], false));
    place.adds("anthropic", &claude).await;
    let list = place.adds("openai", &openai).await;
    let first = format!("/v1/provider/keys/{}", ids(&list)[0]);
    place.calls("DELETE", &first, None).await;
    assert_eq!(place.list().await["keys"][0]["linkPosition"], 1);
    let (agent, room) = place.agent_in_a_room("hermes-agent").await;
    sqlx::query("SELECT public.ai_consent_start(true)")
        .execute(&place.su)
        .await
        .unwrap();
    place.in_it("UPDATE workspace SET ai_consent_mode = 'asking', ai_consent_on_at = clock_timestamp() WHERE id = $1").await;
    let refused = place.asks(agent, room).await;
    let jobs = place.jobs(agent).await;
    place
        .in_it(
            "INSERT INTO ai_consent (workspace_id, member_id, recipient_key, allowed, notice_version, locale, surface) \
             SELECT $1, member_id, 'company:openai', true, 1, 'ko', 'settings' FROM human WHERE workspace_id = $1",
        )
        .await;
    let taken = place.asks(agent, room).await;
    sqlx::query("UPDATE ai_consent_installation SET started_at = NULL")
        .execute(&place.su)
        .await
        .unwrap();
    assert_eq!(refused.0, 409, "{}", refused.1);
    assert!(
        refused.1.to_string().contains("company:openai"),
        "who is asked about: {}",
        refused.1
    );
    assert_eq!(jobs.len(), 0, "nothing was handed on");
    assert_eq!(taken.0, 201, "{}", taken.1);
}

/// KR10. The lists of the team's keys are what may be picked, until somebody of the workspace says otherwise.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_model_the_keys_have_may_be_picked_where_nobody_narrowed() {
    let place = place(true).await;
    let key = place.key(Says(200, vec!["claude-opus-5-6", "claude-next-9"], false));
    place.adds("anthropic", &key).await;
    let (agent, room) = place.agent_in_a_room("hermes-agent").await;
    let (other, _) = place.agent_in_a_room("hermes-agent").await;
    let (pinned, _) = place.agent_in_a_room("hermes-agent").await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (workspace_id, agent_member_id, kind) VALUES ($1, $2, 'operator_env')",
    )
    .bind(place.workspace)
    .bind(pinned)
    .execute(&place.su)
    .await
    .unwrap();
    let base = format!("/v1/workspaces/{}/agents", place.workspace);
    let picks = async |agent: Uuid, model: &str| {
        let body = json!({"instructions": "", "modelPref": model});
        let path = format!("{base}/{agent}/profile");
        place.calls("PUT", &path, Some(body)).await.0
    };
    let may = async |agent: Uuid| {
        let path = format!("{base}/{agent}/allowed-models");
        place
            .calls("GET", &path, None)
            .await
            .1
            .to_string()
            .contains("claude-next-9")
    };
    assert_eq!(picks(agent, "claude-next-9").await, 200);
    assert!(may(agent).await);
    assert_eq!(picks(agent, "claude-not-there").await, 400);
    assert_eq!(
        picks(pinned, "claude-next-9").await,
        400,
        "its model is elsewhere"
    );
    assert!(!may(pinned).await);
    let goes_out_as = async || {
        let (status, answer) = place.asks(agent, room).await;
        assert_eq!(status, 201, "{answer}");
        place.jobs(agent).await.pop().unwrap()["model"].clone()
    };
    assert_eq!(goes_out_as().await, "claude-next-9");

    // Off the list: nobody picks it any more, and who has it keeps it.
    place.says(&key, Says(200, vec!["claude-opus-5-6"], false));
    place
        .calls(
            "POST",
            "/v1/provider/keys/check",
            Some(json!({"again": true})),
        )
        .await;
    assert_eq!(picks(other, "claude-next-9").await, 400);
    assert_eq!(picks(agent, "claude-next-9").await, 200, "the same again");
    assert_eq!(goes_out_as().await, "claude-next-9");
    assert!(!may(agent).await);

    // Somebody narrowed it, to nothing even: that is all there is, as before.
    for narrowed in [json!([]), json!(["claude-haiku-5-5"])] {
        sqlx::query("UPDATE workspace SET settings = settings || jsonb_build_object('allowed_agent_models', $2::jsonb) WHERE id = $1")
            .bind(place.workspace)
            .bind(&narrowed)
            .execute(&place.su)
            .await
            .unwrap();
        assert_eq!(picks(other, "claude-opus-5-6").await, 400, "{narrowed}");
        assert_eq!(picks(agent, "claude-next-9").await, 400, "{narrowed}");
        assert_eq!(goes_out_as().await, "hermes-agent", "{narrowed}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_full_list_takes_no_more() {
    let place = place(true).await;
    for _ in 0..9 {
        let key = place.key(Says(200, vec![], false));
        place.adds("openai", &key).await;
    }
    let body = json!({"company": "openai", "key": Uuid::new_v4()});
    let (status, answer) = place.calls("POST", "/v1/provider/keys", Some(body)).await;
    assert_eq!(
        (status, &answer["error"]["code"]),
        (409, &json!("provider_keys_full"))
    );
    let (_, list) = place.calls("GET", "/v1/provider/keys", None).await;
    assert_eq!(list["keys"].as_array().unwrap().len(), 9);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_new_model_is_news_and_a_lost_one_is_told() {
    let place = place(true).await;
    let key = place.key(Says(
        200,
        vec!["claude-opus-5-5", "claude-sonnet-5-6"],
        false,
    ));
    let list = place.adds("anthropic", &key).await;
    let news = |list: &Value| -> Vec<String> {
        let models = list["models"].as_array().unwrap().iter();
        models
            .filter(|model| model["isNew"] == json!(true))
            .map(|model| model["id"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        news(&list),
        Vec::<String>::new(),
        "what was there is no news"
    );
    let picked = json!({"summary": {"source": "team_link", "linkPosition": 0, "modelId": "claude-opus-5-5"}});
    assert_eq!(
        place
            .calls("PUT", "/v1/provider/default-ai", Some(picked))
            .await
            .0,
        200
    );
    let agent = Uuid::new_v4();
    sqlx::query(
        "WITH one AS (INSERT INTO member (id, workspace_id, kind, display_name, handle) \
                      VALUES ($1, $2, 'agent', 'one', $1::text) RETURNING id) \
         INSERT INTO agent (member_id, workspace_id, model, base_url, model_source) \
         SELECT id, $2, 'claude-opus-5-5', 'https://gateway.invalid/v1', 'agent' FROM one",
    )
    .bind(agent)
    .bind(place.workspace)
    .execute(&place.su)
    .await
    .unwrap();
    place.asked();

    // A look within the hour asks nobody; 「다시 확인」 does.
    let later = vec!["claude-opus-5-6", "claude-sonnet-5-6"];
    place.says(&key, Says(200, later.clone(), true));
    let (status, _) = place
        .calls("POST", "/v1/provider/keys/check", Some(json!({})))
        .await;
    assert_eq!((status, place.asked().len()), (200, 0));
    let again = Some(json!({"again": true}));
    let (_, list) = place
        .calls("POST", "/v1/provider/keys/check", again.clone())
        .await;
    assert_eq!(place.asked().len(), 1);
    assert_eq!(
        list["attention"],
        json!([]),
        "a list in part says nothing of what is not on it"
    );
    assert_eq!(news(&list), Vec::<String>::new());

    place.says(&key, Says(200, later, false));
    place
        .calls("POST", "/v1/provider/keys/check", again.clone())
        .await;
    place.says(
        &key,
        Says(
            200,
            vec!["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6"],
            false,
        ),
    );
    let (_, list) = place
        .calls("POST", "/v1/provider/keys/check", again.clone())
        .await;
    assert_eq!(news(&list), ["claude-fable-5-2"]);
    assert_eq!(
        list["attention"],
        json!([{"kind": "model_gone", "modelId": "claude-opus-5-5", "label": "Claude Opus 5.5",
                "roles": ["summary"], "agentMemberIds": [agent]}])
    );
    let (_, rows) = place.calls("GET", "/v1/provider/default-ai", None).await;
    assert_eq!(
        rows["summary"]["modelId"], "claude-opus-5-5",
        "nobody changes what was picked"
    );

    // No answer takes nothing back; a key its company refuses is told, and a list does not lift an empty balance.
    for (status, told) in [(401, "rejected"), (0, "rejected")] {
        place.says(&key, Says(status, vec![], false));
        let (_, list) = place
            .calls("POST", "/v1/provider/keys/check", again.clone())
            .await;
        assert_eq!(list["keys"][0]["status"], told, "{status}");
        assert_eq!(list["models"].as_array().unwrap().len(), 3);
    }
    // Six a minute.
    assert_eq!(
        place
            .calls("POST", "/v1/provider/keys/check", again)
            .await
            .0,
        429
    );
    sqlx::query("UPDATE provider_model_seen SET first_seen_at = now() - interval '8 days'")
        .execute(&place.su)
        .await
        .unwrap();
    assert_eq!(
        news(&place.list().await),
        Vec::<String>::new(),
        "for seven days"
    );
}

/// 「어느 회사로 보내요」 follows the list, and the consent names every company a summary may come to.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn what_is_said_of_the_companies_follows_the_list() {
    let place = place(true).await;
    let claude = place.key(Says(200, vec![], false));
    let openai = place.key(Says(200, vec![], false));
    place.adds("anthropic", &claude).await;
    let list = place.adds("openai", &openai).await;
    let path = format!("/v1/workspaces/{}/memory/notice", place.workspace);
    let host = async || {
        let (status, notice) = place.calls("GET", &path, None).await;
        assert_eq!(status, 200, "{notice}");
        notice["summary"]["provider"]["host"]
            .as_str()
            .map(str::to_string)
    };
    assert_eq!(host().await.as_deref(), Some("api.anthropic.com"));
    let now = ids(&list);
    let turned = Some(json!({"keyIds": [now[1], now[0]]}));
    place.calls("PUT", "/v1/provider/keys/order", turned).await;
    assert_eq!(host().await.as_deref(), Some("api.openai.com"));
    // A picked model goes to the company that has it.
    let picked = json!({"summary": {"source": "team_link", "linkPosition": 0, "modelId": "claude-opus-5-6"}});
    place
        .calls("PUT", "/v1/provider/default-ai", Some(picked))
        .await;
    assert_eq!(host().await.as_deref(), Some("api.anthropic.com"));

    sqlx::query("SELECT public.ai_consent_start(true)")
        .execute(&place.su)
        .await
        .unwrap();
    let path = format!("/v1/workspaces/{}/members/me/ai-consents", place.workspace);
    let (status, consent) = place.calls("GET", &path, None).await;
    sqlx::query("UPDATE ai_consent_installation SET started_at = NULL")
        .execute(&place.su)
        .await
        .unwrap();
    assert_eq!(status, 200, "{consent}");
    let keys: Vec<&str> = (consent["recipients"].as_array().unwrap().iter())
        .map(|one| one["key"].as_str().unwrap())
        .collect();
    assert!(
        keys.contains(&"company:anthropic") && keys.contains(&"company:openai"),
        "{consent}"
    );
}

/// 「고른 모델로만 답하기」: off for everybody, kept when a write leaves it out.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_agent_may_be_kept_to_its_model() {
    let place = place(true).await;
    let agent = Uuid::new_v4();
    sqlx::query(
        "WITH one AS (INSERT INTO member (id, workspace_id, kind, display_name, handle) \
                      VALUES ($1, $2, 'agent', 'one', $1::text) RETURNING id), \
              two AS (INSERT INTO workspace_membership (workspace_id, member_id, role) SELECT $2, id, 'member' FROM one) \
         INSERT INTO agent (member_id, workspace_id, model, base_url) \
         SELECT id, $2, 'claude-opus-5-6', 'https://gateway.invalid/v1' FROM one",
    )
    .bind(agent)
    .bind(place.workspace)
    .execute(&place.su)
    .await
    .unwrap();
    let path = format!("/v1/workspaces/{}/agents/{agent}/profile", place.workspace);
    for (body, only) in [
        (json!({"instructions": ""}), false),
        (json!({"instructions": "", "modelOnly": true}), true),
        (json!({"instructions": "짧게 답해요"}), true),
        (json!({"instructions": "", "modelOnly": false}), false),
    ] {
        let (status, answer) = place.calls("PUT", &path, Some(body)).await;
        assert_eq!(
            (status, &answer["profile"]["modelOnly"]),
            (200, &json!(only)),
            "{answer}"
        );
        let (_, read) = place.calls("GET", &path, None).await;
        assert_eq!(read["profile"]["modelOnly"], json!(only));
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn nobody_but_the_operator() {
    let place = place(true).await;
    let key = place.key(Says(200, vec![], false));
    let list = place.adds("openai", &key).await;
    let one = format!("/v1/provider/keys/{}", ids(&list)[0]);
    place.asked();
    for (method, path, body) in [
        ("GET", "/v1/provider/keys", None),
        (
            "POST",
            "/v1/provider/keys",
            Some(json!({"company": "openai", "key": Uuid::new_v4()})),
        ),
        ("PUT", one.as_str(), Some(json!({"key": Uuid::new_v4()}))),
        ("DELETE", one.as_str(), None),
        (
            "PUT",
            "/v1/provider/keys/order",
            Some(json!({"keyIds": []})),
        ),
        (
            "POST",
            "/v1/provider/keys/check",
            Some(json!({"again": true})),
        ),
    ] {
        let (status, _) = place.calls_as(&place.other, method, path, body).await;
        assert_eq!(status, 403, "{method} {path}");
    }
    assert!(place.asked().is_empty());
    assert_eq!(ids(&place.list().await), ids(&list));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn closed_it_reads_nothing_by_itself() {
    let place = place(false).await;
    let first = place.key(Says(401, vec![], false));
    let second = place.key(Says(200, vec!["gpt-6.2-sol"], false));
    place.adds("anthropic", &first).await;
    let list = place.adds("openai", &second).await;
    assert_eq!(list["relayEnabled"], json!(false));
    // Only the first is ever asked, good or not.
    assert_eq!(
        rows(&list),
        [
            row("anthropic", "rejected", true),
            row("openai", "ok", false)
        ]
    );
    place.asked();
    sqlx::query("UPDATE provider_key_state SET models_claimed_at = now() - interval '2 days'")
        .execute(&place.su)
        .await
        .unwrap();
    let (status, _) = place
        .calls("POST", "/v1/provider/keys/check", Some(json!({})))
        .await;
    assert_eq!((status, place.asked().len()), (200, 0));
    let again = Some(json!({"again": true}));
    place.calls("POST", "/v1/provider/keys/check", again).await;
    assert_eq!(place.asked().len(), 2);
    let (_, rows) = place.calls("GET", "/v1/provider/default-ai", None).await;
    assert_eq!(rows["teamAgent"]["linkPosition"], 0);
    assert_eq!(rows["teamAgent"]["modelId"], "claude-sonnet-5-6");
}
