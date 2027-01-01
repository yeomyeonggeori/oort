//! ADR-0251의 허락 표와 실제 앱 요청을 격리한 공간에서 확인해요.
#[path = "common/apps_pg.rs"]
mod apps_pg;
#[path = "common/ai_consent.rs"]
pub mod consent_common;
#[path = "ai_consent/receiving.rs"]
mod receiving;
#[path = "ai_consent/sending.rs"]
mod sending;

use apps_pg::*;
use chrono::{Duration, Utc};
use momo_db::{sqlx, PgPool};
use momo_server::config::{AiConsentSettings, SettingsConfig};
use momo_settings::ai_consent::ai_consent_is_on_in_tx as is_on;
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::{
    postgres::{PgPoolOptions, PgTransactionManager},
    TransactionManager,
};
use uuid::Uuid;

const OWN: &str = "members/me/ai-consents";
const SCHEDULE: &str = "ai-consents/schedule";
const KEY: &str = "company:openai";
const OTHER: &str = "host:custom.example";
fn date(days: i64) -> String {
    (Utc::now() + Duration::days(days)).to_rfc3339_opts(chrono::SecondsFormat::Micros, true)
}

struct World {
    db: PgPool,
    ws: Uuid,
    me: Uuid,
    jwt: String,
    admin: String,
    base: String,
    agent: Uuid,
    owner: Uuid,
}

fn choice(key: &str, yes: bool, expected: Value) -> Value {
    json!({"key":key,"noticeVersion":1,"allowed":yes,"expectedAt":expected})
}

fn answers(choices: Vec<Value>) -> Value {
    json!({"surface":"settings","locale":"ko","choices":choices})
}

fn both(yes: bool) -> Value {
    answers(vec![
        choice(KEY, yes, Value::Null),
        choice(OTHER, yes, Value::Null),
    ])
}

async fn call(base: &str, ws: Uuid, path: &str, token: &str, input: Option<Value>) -> (u16, Value) {
    let method = if input.is_some() {
        Method::PUT
    } else {
        Method::GET
    };
    let mut req =
        reqwest::Client::new().request(method, format!("{base}/v1/workspaces/{ws}/{path}"));
    if !token.is_empty() {
        req = req.bearer_auth(token);
    }
    if let Some(input) = input {
        req = req.json(&input);
    }
    let response = req.send().await.unwrap();
    let status = response.status().as_u16();
    let wire = response.bytes().await.unwrap();
    (status, serde_json::from_slice(&wire).unwrap_or(Value::Null))
}

async fn team_key(w: &World, pos: i32, url: &str, reply: bool, summary: bool, live: bool) {
    sqlx::query("INSERT INTO workspace_provider_link
            (id,workspace_id,slot_kind,position,provider,provider_format,base_url,is_direct_url,billing_org,
             allowed_models,key_source,use_team_agent_reply,use_automated_work,use_voice_transcription,
             enabled,envelope_format,envelope_body_generation,envelope_wrap_generation,envelope_master_key_ref,
             sealed_envelope,bearer_kind,bearer_last4,bearer_unsafe,revision,created_by,updated_by)
            VALUES ($1,$2,CASE WHEN $3=0 THEN 'primary' ELSE 'fallback' END,$3,'custom','openai',$4,true,'fixture',
             '{}','workspace_team',$5,$6,true,$7,2,1,1,'fixture',$8,'bearer','0000',false,1,$9,$9)")
        .bind(Uuid::new_v4()).bind(w.ws).bind(pos).bind(url).bind(reply).bind(summary).bind(live)
        .bind(vec![1u8;32]).bind(w.owner).execute(&w.db).await.unwrap();
}

fn keys(body: &Value) -> Vec<&str> {
    body["recipients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap())
        .collect()
}

impl World {
    async fn new() -> Self {
        Self::with_keys(false).await
    }

    async fn with_keys(old: bool) -> Self {
        let w = Self::empty(old).await;
        team_key(&w, 0, "https://chatgpt.com/backend-api", true, false, true).await;
        team_key(
            &w,
            1,
            "https://custom.example/private?key=hidden",
            true,
            false,
            true,
        )
        .await;
        w
    }

    async fn empty(old: bool) -> Self {
        ensure_schema_and_roles();
        let db = superuser_pool().await;
        let pool = momo_app_pool().await;
        let mut consent = AiConsentSettings::at_start(&pool, true).await.unwrap();
        consent.local_origins = vec!["https://local.example:443".into()];
        let ws = if old {
            sqlx::query_scalar("INSERT INTO workspace(slug,name,created_at)
                SELECT $1,$1,started_at - interval '1 second' FROM ai_consent_installation RETURNING id")
                .bind(Uuid::new_v4().to_string()).fetch_one(&db).await.unwrap()
        } else {
            seed_workspace(&db).await
        };
        let (owner, admin) = seed_human(&db, ws, "owner", "admin").await;
        let (me, jwt) = seed_human(&db, ws, "guest", "guest").await;
        let agent = seed_managed_agent(&db, ws, owner, "helper").await.id;
        let base = start_server_with_consent(pool, ServerOptions::hosted_open(), consent).await;
        Self {
            db,
            ws,
            me,
            jwt,
            admin,
            base,
            agent,
            owner,
        }
    }

    async fn with_env(&mut self, pool: PgPool, url: &str) {
        let mut settings = SettingsConfig::default();
        settings.env_provider.base_url = url.to_owned();
        settings.env_provider.bearer = "fixture-key".into();
        let mut consent = AiConsentSettings::at_start(&pool, false).await.unwrap();
        consent.local_origins = vec!["https://local.example:443".into()];
        self.base =
            start_server_with_provider(pool, ServerOptions::hosted_open(), consent, settings).await;
    }

    async fn request(&self, path: &str, token: &str, input: Option<Value>, status: u16) -> Value {
        let (got, body) = call(&self.base, self.ws, path, token, input).await;
        assert_eq!(got, status, "{path} {body}");
        body
    }
    async fn get(&self) -> Value {
        self.request(OWN, &self.jwt, None, 200).await
    }
    async fn put(&self, body: Value, status: u16) -> Value {
        self.request(OWN, &self.jwt, Some(body), status).await
    }
    async fn count(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM ai_consent WHERE workspace_id=$1")
            .bind(self.ws)
            .fetch_one(&self.db)
            .await
            .unwrap()
    }
    async fn ask(&self) -> Value {
        self.request(SCHEDULE, &self.admin, Some(json!({"onAt":date(7)})), 200)
            .await
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn full_person_session_only() {
    let w = World::new().await;
    let agent = seed_generic_agent_bearer(&w.db, w.ws, w.agent).await;
    let narrow = momo_auth::sign_push_fetch(w.me, w.ws, TEST_JWT_SECRET)
        .unwrap()
        .token;
    let other = seed_workspace(&w.db).await;
    let (_, foreign) = seed_human(&w.db, other, "owner", "outside").await;
    for (token, code) in [("", 401), (&agent, 403), (&narrow, 403), (&foreign, 403)] {
        w.request(OWN, token, None, code).await;
        w.request(OWN, token, Some(both(true)), code).await;
        w.request(SCHEDULE, token, Some(json!({"onAt":date(7)})), code)
            .await;
    }
    w.request(SCHEDULE, &w.jwt, Some(json!({"onAt":date(7)})), 403)
        .await;
    let mut proxy = both(true);
    proxy["memberId"] = json!(w.me);
    w.request(OWN, &w.admin, Some(proxy), 400).await;
    let mut join = both(true);
    join["surface"] = json!("join");
    let mut missing = both(true);
    missing["choices"][0]
        .as_object_mut()
        .unwrap()
        .remove("expectedAt");
    for bad in [
        join,
        missing,
        answers(vec![]),
        answers(vec![choice(KEY, true, Value::Null); 2]),
    ] {
        w.put(bad, 400).await;
    }
    sqlx::query("UPDATE member SET status='suspended' WHERE id=$1")
        .bind(w.me)
        .execute(&w.db)
        .await
        .unwrap();
    let status = call(&w.base, w.ws, OWN, &w.jwt, Some(both(true))).await.0;
    assert!(matches!(status, 401 | 403));
    assert_eq!(w.count().await, 0);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn put_batch_is_atomic_and_idempotent() {
    let w = World::new().await;
    let before = w.get().await;
    assert_eq!(before["recipients"].as_array().unwrap().len(), 2);
    assert_eq!(before["recipients"][1]["label"], "custom.example");
    assert!(!before.to_string().contains("private"));
    let mut bad = both(true);
    bad["choices"][1]["noticeVersion"] = json!(2);
    assert_eq!(w.put(bad, 409).await["error"]["code"], "ai_consent_stale");
    assert_eq!(w.get().await, before);
    let first = w.put(both(true), 200).await;
    assert_ne!(first, before);
    assert_eq!(w.put(both(true), 200).await, first);
    assert_eq!(w.count().await, 2);
    assert_eq!(
        w.request(OWN, &w.admin, None, 200).await["recipients"][0]["allowed"],
        Value::Null
    );
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn stale_put_cannot_reenable() {
    let w = World::new().await;
    let first = w.put(both(true), 200).await;
    let at = first["recipients"][0]["decidedAt"].clone();
    let off = w
        .put(answers(vec![choice(KEY, false, at.clone())]), 200)
        .await;
    assert_ne!(off["recipients"][0]["decidedAt"], at);
    for stale in [Value::Null, at] {
        let failed = w
            .put(
                answers(vec![
                    choice(OTHER, false, first["recipients"][1]["decidedAt"].clone()),
                    choice(KEY, true, stale),
                ]),
                409,
            )
            .await;
        assert_eq!(failed["error"]["code"], "ai_consent_stale");
        assert_eq!(w.get().await, off);
    }
    let (a, b) = tokio::join!(
        call(
            &w.base,
            w.ws,
            OWN,
            &w.jwt,
            Some(answers(vec![choice(
                KEY,
                true,
                off["recipients"][0]["decidedAt"].clone()
            )]))
        ),
        call(
            &w.base,
            w.ws,
            OWN,
            &w.jwt,
            Some(answers(vec![choice(
                KEY,
                true,
                off["recipients"][0]["decidedAt"].clone()
            )]))
        )
    );
    assert_eq!(a.0, 200);
    assert_eq!(a, b);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn only_expansion_asks_again() {
    let mut w = World::new().await;
    let same = w.put(both(true), 200).await;
    let pool = momo_app_pool().await;
    let mut consent = AiConsentSettings::at_start(&pool, false).await.unwrap();
    consent.notice_version = |r| {
        if r.key == KEY {
            Some(2)
        } else {
            r.notice_version()
        }
    };
    w.base = start_server_with_consent(pool, ServerOptions::hosted_open(), consent).await;
    let changed = w.get().await;
    assert_eq!(changed["recipients"][0]["allowed"], Value::Null);
    assert_eq!(changed["recipients"][0]["noticeVersion"], 2);
    w.put(both(true), 409).await;
    let mut expanded = choice(KEY, true, same["recipients"][0]["decidedAt"].clone());
    expanded["noticeVersion"] = json!(2);
    assert_eq!(
        w.put(answers(vec![expanded]), 200).await["recipients"][0]["allowed"],
        true
    );
    assert_eq!(changed["recipients"][1], same["recipients"][1]);
    assert_eq!(
        changed["recipients"][0]["decidedAt"],
        same["recipients"][0]["decidedAt"]
    );
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn disconnected_can_only_turn_off() {
    let w = World::new().await;
    let first = w.put(both(true), 200).await;
    sqlx::query(
        "UPDATE workspace_provider_link SET enabled=false WHERE workspace_id=$1 AND position=0",
    )
    .bind(w.ws)
    .execute(&w.db)
    .await
    .unwrap();
    let missing = w.get().await;
    assert_eq!(missing["disconnected"][0]["key"], KEY);
    w.put(both(true), 409).await;
    let close = answers(vec![choice(
        KEY,
        false,
        first["recipients"][0]["decidedAt"].clone(),
    )]);
    assert!(w
        .put(close.clone(), 200)
        .await
        .get("disconnected")
        .is_none());
    w.put(close, 200).await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn new_space_starts_on() {
    let w = World::new().await;
    let mut tx = w.db.begin().await.unwrap();
    sqlx::query("UPDATE ai_consent_installation SET started_at=NULL")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(!is_on(&mut tx, w.ws).await.unwrap());
    let enabled: bool = sqlx::query_scalar("SELECT ai_consent_start(false)")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!enabled);
    let closed = start_server_with_consent(
        momo_app_pool().await,
        ServerOptions::hosted_open(),
        AiConsentSettings {
            enabled,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        call(&closed, w.ws, OWN, &w.jwt, None).await,
        (200, json!({"mode":"off","onAt":null,"recipients":[]}))
    );
    for (path, input) in [
        (OWN, Some(both(true))),
        (SCHEDULE, Some(json!({"onAt":date(7)}))),
    ] {
        assert_eq!(call(&closed, w.ws, path, &w.jwt, input).await.0, 404);
    }
    let current = |base: &str| format!("{base}/v1/workspaces/{}/members/me/main-agent", w.ws);
    let read = |url: String| async {
        reqwest::Client::new()
            .get(url)
            .bearer_auth(&w.jwt)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
    };
    let bytes = read(current(&closed)).await;
    assert_eq!(bytes, read(current(&w.base)).await);
    assert_eq!(w.count().await, 0);
    assert_eq!(w.get().await["mode"], "on");
    w.request(SCHEDULE, &w.admin, Some(json!({"onAt":date(7)})), 409)
        .await;
    sqlx::query("SELECT ai_consent_start(true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(!is_on(&mut tx, w.ws).await.unwrap());
    tx.rollback().await.unwrap();
    let pool = momo_app_pool().await;
    let saved = AiConsentSettings::at_start(&pool, false).await.unwrap();
    assert!(saved.enabled);
    let restarted = start_server_with_consent(pool, ServerOptions::hosted_open(), saved).await;
    assert_eq!(
        call(&restarted, w.ws, OWN, &w.jwt, None).await.1["mode"],
        "on"
    );
    assert!(worker_on(&w).await);
    assert_eq!(bytes, read(current(&closed)).await);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn admin_sees_only_answered_count() {
    let w = World::with_keys(true).await;
    assert_eq!(w.ask().await["answeredCount"], 0);
    assert!(w.get().await.get("answeredCount").is_none());
    let first = w.put(both(false), 200).await;
    let read = w.request(OWN, &w.admin, None, 200).await;
    assert_eq!(read["mode"], "asking");
    assert_eq!(read["answeredCount"], 1);
    assert_eq!(read.as_object().unwrap().len(), 4);
    w.put(
        answers(vec![choice(
            KEY,
            true,
            first["recipients"][0]["decidedAt"].clone(),
        )]),
        200,
    )
    .await;
    assert_eq!(w.request(OWN, &w.admin, None, 200).await, read);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn earlier_of_all_answers_or_deadline_wins() {
    let w = World::with_keys(true).await;
    w.ask().await;
    let partial = w
        .put(answers(vec![choice(KEY, true, Value::Null)]), 200)
        .await;
    assert_eq!(partial["mode"], "asking");
    assert_eq!(
        w.request(OWN, &w.admin, Some(both(false)), 200).await["answeredCount"],
        1
    );
    assert_eq!(w.put(both(true), 200).await["mode"], "on");
    seed_human(&w.db, w.ws, "member", "newcomer").await;
    assert_eq!(w.get().await["mode"], "on");
    let later = World::with_keys(true).await;
    later.ask().await;
    assert!(!worker_on(&later).await);
    sqlx::query("UPDATE workspace SET ai_consent_on_at=now()-interval '1 second' WHERE id=$1")
        .bind(later.ws)
        .execute(&later.db)
        .await
        .unwrap();
    assert!(worker_on(&later).await);
    assert_eq!(later.get().await["mode"], "on");
}

async fn policy(w: &World, space: Option<Uuid>, requester: Option<Uuid>, want: i64, allowed: bool) {
    let mut tx = w.db.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true),set_config('app.requester_member_id',$2,true)")
        .bind(space.map(|x|x.to_string()).unwrap_or_default()).bind(requester.map(|x|x.to_string()).unwrap_or_default())
        .execute(&mut *tx).await.unwrap();
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_consent")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(rows, want);
    let changes = sqlx::query("UPDATE ai_consent SET locale='en'")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(changes.rows_affected() as i64, want);
    let answer: bool = sqlx::query_scalar("SELECT public.ai_consent_allows($1,$2,$3,1)")
        .bind(w.ws)
        .bind(w.me)
        .bind(KEY)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(answer, allowed);
    let wrong: bool = sqlx::query_scalar("SELECT public.ai_consent_allows($1,$2,$3,2)")
        .bind(w.ws)
        .bind(w.me)
        .bind(KEY)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!wrong);
    if space != Some(w.ws) || requester != Some(w.me) {
        let denied = sqlx::query(
            "INSERT INTO ai_consent(workspace_id,member_id,recipient_key,allowed,notice_version,locale,surface)
             VALUES ($1,$2,'host:another.example',true,1,'ko','settings')",
        )
        .bind(w.ws)
        .bind(w.me)
        .execute(&mut *tx)
        .await
        .unwrap_err();
        assert_eq!(
            denied.as_database_error().unwrap().code().as_deref(),
            Some("42501")
        );
    }
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn own_rows_only_after_both_bootstraps() {
    let w = World::new().await;
    let (admin, _) = seed_human(&w.db, w.ws, "admin", "second").await;
    w.put(both(true), 200).await;
    for file in ["bootstrap_runtime_roles.sql", "bootstrap_roles.sql"] {
        let path = momo_test_support::bootstrap_roles_path().with_file_name(file);
        let result = std::process::Command::new(momo_test_support::resolve_psql())
            .args(["-X", "-q", "-v", "ON_ERROR_STOP=1"])
            .arg(database_url())
            .arg("-f")
            .arg(path)
            .env(
                "MOMO_APP_POSTGRES_PASSWORD",
                momo_test_support::momo_app_password(),
            )
            .env(
                "RELAY_POSTGRES_PASSWORD",
                momo_test_support::momo_relay_password(),
            )
            .env(
                "WORKER_POSTGRES_PASSWORD",
                momo_test_support::momo_worker_password(),
            )
            .env(
                "NOTIFIER_POSTGRES_PASSWORD",
                momo_test_support::momo_notifier_password(),
            )
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let forced:bool=sqlx::query_scalar("SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='ai_consent'::regclass")
            .fetch_one(&w.db).await.unwrap();
        assert!(forced);
        let wrong: Vec<String> = sqlx::query_scalar(
            "SELECT rolname::text FROM pg_roles WHERE (starts_with(rolname,'momo_') OR rolname='mem_definer')
              AND rolname <> 'momo_consent_definer' AND (
                has_any_column_privilege(rolname,'ai_consent','SELECT,INSERT,UPDATE,REFERENCES') <> (rolname='momo_app')
                OR has_table_privilege(rolname,'ai_consent','DELETE,UPDATE,TRUNCATE,TRIGGER')
                OR has_column_privilege(rolname,'ai_consent','recipient_key','UPDATE')
                OR has_any_column_privilege(rolname,'ai_consent_installation','SELECT,INSERT,UPDATE,REFERENCES')
                OR has_function_privilege(rolname,'ai_consent_start(boolean)','EXECUTE') <> (rolname='momo_app')
                OR has_function_privilege(rolname,'ai_consent_phase(uuid)','EXECUTE')
                    <> (rolname IN ('momo_app','momo_worker','momo_helper_read','mem_definer'))
                OR has_function_privilege(rolname,'ai_consent_allows(uuid,uuid,text,integer)','EXECUTE')
                    <> (rolname IN ('momo_app','momo_worker','momo_helper_read','mem_definer'))
                OR has_function_privilege(rolname,'ai_consent_answered(uuid,text[],integer[])','EXECUTE') <> (rolname='momo_app'))"
        ).fetch_all(&w.db).await.unwrap();
        assert!(wrong.is_empty(), "{wrong:?}");
        policy(&w, Some(w.ws), Some(w.me), 2, true).await;
        for actor in [None, Some(admin), Some(w.agent)] {
            policy(&w, Some(w.ws), actor, 0, true).await;
        }
        policy(&w, Some(Uuid::new_v4()), Some(w.me), 0, false).await;
        policy(&w, None, Some(w.me), 0, false).await;
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn allows_false_without_workspace_or_active_author() {
    let w = World::new().await;
    policy(&w, Some(w.ws), Some(w.me), 0, false).await;
    let old = w.put(both(true), 200).await;
    policy(&w, None, Some(w.me), 0, false).await;
    policy(&w, Some(w.ws), Some(w.me), 2, true).await;
    for role in ["momo_worker", "momo_helper_read", "mem_definer"] {
        let mut tx = w.db.begin().await.unwrap();
        sqlx::query(&format!("SET LOCAL ROLE {role}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        for (ws, expected) in [
            ("", false),
            (&Uuid::new_v4().to_string()[..], false),
            (&w.ws.to_string()[..], true),
        ] {
            sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
                .bind(ws)
                .execute(&mut *tx)
                .await
                .unwrap();
            let yes: bool = sqlx::query_scalar("SELECT ai_consent_allows($1,$2,$3,1)")
                .bind(w.ws)
                .bind(w.me)
                .bind(KEY)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(yes, expected, "{role}");
        }
        tx.rollback().await.unwrap();
    }
    sqlx::query("UPDATE member SET status='suspended' WHERE id=$1")
        .bind(w.me)
        .execute(&w.db)
        .await
        .unwrap();
    policy(&w, Some(w.ws), Some(w.me), 0, false).await;
    sqlx::query("UPDATE member SET status='active' WHERE id=$1")
        .bind(w.me)
        .execute(&w.db)
        .await
        .unwrap();
    w.put(
        answers(vec![choice(
            KEY,
            false,
            old["recipients"][0]["decidedAt"].clone(),
        )]),
        200,
    )
    .await;
    policy(&w, Some(w.ws), Some(w.me), 2, false).await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn leave_kick_delete_and_rejoin_clear_choices() {
    let w = World::new().await;
    // 나가거나 내보낼 때 멤버십이 끝나요. 같은 번호로 돌아와도 앞 답은 없어요.
    for _ in 0..2 {
        w.put(both(true), 200).await;
        sqlx::query("DELETE FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2")
            .bind(w.ws)
            .bind(w.me)
            .execute(&w.db)
            .await
            .unwrap();
        assert_eq!(w.count().await, 0);
        policy(&w, Some(w.ws), Some(w.me), 0, false).await;
        assert!(matches!(
            call(&w.base, w.ws, OWN, &w.jwt, Some(both(true))).await.0,
            401 | 403
        ));
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id,member_id,role) VALUES ($1,$2,'guest')",
        )
        .bind(w.ws)
        .bind(w.me)
        .execute(&w.db)
        .await
        .unwrap();
        assert!(w.get().await["recipients"][0]["decidedAt"].is_null());
    }
    w.put(both(true), 200).await;
    sqlx::query("DELETE FROM member WHERE id=$1")
        .bind(w.me)
        .execute(&w.db)
        .await
        .unwrap();
    assert_eq!(w.count().await, 0);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn only_live_connections_and_declared_local_origins() {
    let w = World::new().await;
    let owner = seed_human(&w.db, w.ws, "member", "author").await.0;
    let outside = seed_hosted_agent(&w.db, w.ws, owner, "outside", &[], true, false).await;
    seed_hosted_agent(&w.db, w.ws, owner, "pending", &[], false, false).await;
    let connection: Uuid =
        sqlx::query_scalar("SELECT id FROM hosted_agent_connection WHERE agent_member_id=$1")
            .bind(outside.id)
            .fetch_one(&w.db)
            .await
            .unwrap();
    let device = seed_subscription_agent(&w.db, w.ws, owner, "computer", true).await;
    team_key(&w, 2, "https://local.example/v1", true, false, true).await;
    let stale = seed_cohosted_agent(&w.db, w.ws, owner, "paused").await.id;
    sqlx::query("UPDATE agent_profile SET paused=true WHERE agent_member_id=$1")
        .bind(stale)
        .execute(&w.db)
        .await
        .unwrap();
    let list = w.get().await;
    let keys: Vec<_> = list["recipients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys.len(), 5, "{keys:?}");
    for id in [device.id, connection] {
        assert!(keys.contains(&format!("connection:{id}").as_str()));
    }
    assert_eq!(keys.last(), Some(&"local"));
    w.put(answers(vec![choice("local", true, Value::Null)]), 409)
        .await;
}

// 합본에서 실제로 연결한 스키마를 따라가며 필수 칸, 모르는 칸, 자료형과 null을 확인해요.
fn assert_shape(spec: &Value, schema: &Value, wire: &Value) {
    if let Some(reference) = schema["$ref"].as_str() {
        return assert_shape(
            spec,
            spec.pointer(reference.strip_prefix('#').unwrap()).unwrap(),
            wire,
        );
    }
    if wire.is_null() {
        assert_eq!(schema["nullable"], true, "{schema}");
        return;
    }
    if let Some(values) = schema["enum"].as_array() {
        assert!(values.contains(wire), "{wire}");
    }
    match schema["type"].as_str().unwrap() {
        "object" => {
            assert_eq!(schema["additionalProperties"], false);
            for key in schema["required"].as_array().unwrap() {
                assert!(wire.get(key.as_str().unwrap()).is_some(), "{key} {wire}");
            }
            for (key, value) in wire.as_object().unwrap() {
                assert_shape(spec, schema["properties"].get(key).unwrap(), value);
            }
        }
        "array" => {
            for value in wire.as_array().unwrap() {
                assert_shape(spec, &schema["items"], value);
            }
        }
        "integer" => assert!(wire.is_i64()),
        "boolean" => assert!(wire.is_boolean()),
        "string" => {
            let value = wire.as_str().unwrap();
            if schema["format"] == "date-time" {
                chrono::DateTime::parse_from_rfc3339(value).unwrap();
            }
        }
        _ => panic!("{schema}"),
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn openapi_matches_wire() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/api/openapi.yaml"
    );
    let output = std::process::Command::new("ruby")
        .args([
            "-ryaml",
            "-rjson",
            "-e",
            "puts JSON.generate(YAML.load_file(ARGV[0]))",
            path,
        ])
        .output()
        .or_else(|_| {
            std::process::Command::new("python3")
                .args([
                    "-c",
                    "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))",
                    path,
                ])
                .output()
        })
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let spec: Value = serde_json::from_slice(&output.stdout).unwrap();
    let own = &spec["paths"]["/v1/workspaces/{workspaceId}/members/me/ai-consents"];
    let schedule = &spec["paths"]["/v1/workspaces/{workspaceId}/ai-consents/schedule"]["put"];
    let w = World::with_keys(true).await;
    let at = json!({"onAt":date(7)});
    let asking = w.request(SCHEDULE, &w.admin, Some(at.clone()), 200).await;
    assert_eq!(asking["answeredCount"], 0);
    let answer = both(true);
    let saved = w.put(answer.clone(), 200).await;
    sqlx::query(
        "UPDATE workspace_provider_link SET enabled=false WHERE workspace_id=$1 AND position=0",
    )
    .bind(w.ws)
    .execute(&w.db)
    .await
    .unwrap();
    team_key(&w, 2, "https://예시.example", true, false, true).await;
    let read = w.get().await;
    assert_eq!(read["disconnected"][0]["key"], KEY);
    assert_eq!(read["unavailable"][0]["slot"], 2);
    assert_eq!(keys(&read), [OTHER]);
    for (operation, name, response) in [
        (&own["get"], "getAiConsents", read),
        (&own["put"], "putAiConsents", saved),
        (schedule, "scheduleAiConsents", asking),
    ] {
        assert_eq!(operation["operationId"], name);
        let schema = &operation["responses"]["200"]["content"]["application/json"]["schema"];
        assert_eq!(schema["$ref"], "#/components/schemas/AiConsents");
        assert_shape(&spec, schema, &response);
    }
    for (operation, body) in [(&own["put"], answer), (schedule, at)] {
        assert_shape(
            &spec,
            &operation["requestBody"]["content"]["application/json"]["schema"],
            &body,
        );
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn team_reply_summary_backup_and_personal_use_their_actual_addresses() {
    let w = World::empty(false).await;
    let owner: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id=$1 AND role='owner'",
    )
    .bind(w.ws)
    .fetch_one(&w.db)
    .await
    .unwrap();
    for (pos, url, reply, summary, live) in [
        (0, "https://api.anthropic.com", true, false, true),
        (1, "https://summary.example/path", false, true, true),
        (2, "https://backup.example/path", true, false, true),
        (3, "https://unused.example", false, false, true),
        (4, "https://disabled.example", true, true, false),
    ] {
        team_key(&w, pos, url, reply, summary, live).await;
    }
    let agent = seed_managed_agent(&w.db, w.ws, owner, "personal").await.id;
    sqlx::query("UPDATE agent SET invocation_scope='owner_only',uses_owner_key=true,
                 classification='personal',classification_status='classified',classification_pending_reason=NULL,
                 classification_source='assigned_key_registration',registered_by_member_id=$2,classified_at=now()
                 WHERE member_id=$1").bind(agent).bind(owner).execute(&w.db).await.unwrap();
    sqlx::query("INSERT INTO personal_provider_link (workspace_id,owner_member_id,format,base_url,bearer_ciphertext,key_fingerprint,issued_by)
                 VALUES ($1,$2,'openai','https://api.x.ai/v1',$3,$4,$2)")
        .bind(w.ws).bind(owner).bind(vec![1u8;32]).bind(format!("{}{}",Uuid::new_v4().simple(),Uuid::new_v4().simple()))
        .execute(&w.db).await.unwrap();
    let body = w.get().await;
    let keys: Vec<_> = body["recipients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap())
        .collect();
    assert_eq!(
        keys,
        [
            "company:anthropic",
            "company:xai",
            "host:backup.example",
            "host:summary.example"
        ]
    );
}

// 설치 키는 한 연결에서만 임시로 넣어요. 앱의 거래가 끝나도 바깥 거래를 되돌릴 수 있어요.
async fn installation(w: &mut World, head: &str) -> PgPool {
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url())
        .await
        .unwrap();
    let mut conn = pool.acquire().await.unwrap();
    PgTransactionManager::begin(&mut conn, None).await.unwrap();
    sqlx::query(
        "INSERT INTO provider_link(base_url,mode,bearer_ciphertext)
                   VALUES ($1,'external-hermes','fixture')",
    )
    .bind(head)
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_link_chain(position,base_url,mode,bearer_ciphertext,enabled)
         VALUES (1,'https://backup.example:8765/private','external-hermes','fixture',true),
                (2,'https://disabled.example/api','external-hermes','fixture',false)",
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *conn)
        .await
        .unwrap();
    drop(conn);
    w.with_env(pool.clone(), "https://env.example/v1").await;
    pool
}

async fn restore_installation(pool: PgPool) {
    let mut conn = pool.acquire().await.unwrap();
    PgTransactionManager::rollback(&mut conn).await.unwrap();
    drop(conn);
    pool.close().await;
}

#[tokio::test]
#[ignore = "공용 키가 없는 격리 PostgreSQL에서 확인해요."]
async fn installation_origins_include_legacy_keys_and_only_enabled_backups() {
    let mut w = World::empty(false).await;
    sqlx::query("UPDATE agent SET base_url='https://unused.example' WHERE member_id=$1")
        .bind(w.agent)
        .execute(&w.db)
        .await
        .unwrap();
    assert!(keys(&w.get().await).is_empty());
    w.with_env(momo_app_pool().await, "https://env.example/v1")
        .await;
    assert_eq!(keys(&w.get().await), ["host:env.example"]);
    let pool = installation(&mut w, "https://chatgpt.com/backend-api/codex").await;
    let read = w.get().await;
    assert_eq!(keys(&read), [KEY, "host:backup.example"]);
    assert!(!read.to_string().contains("8765"));
    assert!(!read.to_string().contains("private"));
    restore_installation(pool).await;
}

#[tokio::test]
#[ignore = "공용 키가 없는 격리 PostgreSQL에서 확인해요."]
async fn unreadable_head_has_a_number_and_never_uses_env() {
    let mut w = World::empty(false).await;
    for url in [
        "https://예시.example/v1",
        "https://api%2eopenai.com",
        "https://user@api.openai.com",
        r"https://api.openai.com/v1\path",
        r"https://other.example\@api.openai.com/v1",
        "https://a.example/\t",
    ] {
        let pool = installation(&mut w, url).await;
        let read = w.get().await;
        assert_eq!(keys(&read), ["host:backup.example"], "{url}");
        assert_eq!(
            read["unavailable"],
            json!([{"slot":0, "label":"주소를 알 수 없음"}])
        );
        w.put(
            answers(vec![choice("host:env.example", true, Value::Null)]),
            409,
        )
        .await;
        restore_installation(pool).await;
    }
}

#[tokio::test]
#[ignore = "공용 키가 없는 격리 PostgreSQL에서 확인해요."]
async fn team_pin_uses_only_its_installed_slot() {
    let mut w = World::empty(false).await;
    team_key(&w, 0, "https://unused.example", false, false, false).await;
    sqlx::query("INSERT INTO agent_provider_pin(agent_member_id,workspace_id,kind,link_position,link_endpoint_label)
        VALUES ($1,$2,'team_link',0,'https://env.example/v1')")
        .bind(w.agent).bind(w.ws).execute(&w.db).await.unwrap();
    w.with_env(momo_app_pool().await, "https://env.example/v1")
        .await;
    assert!(keys(&w.get().await).is_empty());
    sqlx::query("UPDATE agent_provider_pin SET link_position=1,link_endpoint_label='https://backup.example:8765/private'
                 WHERE agent_member_id=$1").bind(w.agent).execute(&w.db).await.unwrap();
    let pool = installation(&mut w, "https://api.openai.com/v1").await;
    assert_eq!(keys(&w.get().await), ["host:backup.example"]);
    restore_installation(pool).await;
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn operator_pin_provider_change_asks_again_even_on_local_origin() {
    let mut w = World::empty(false).await;
    team_key(&w, 0, "https://unused.example", false, false, false).await;
    sqlx::query(
        "INSERT INTO agent_provider_pin(agent_member_id,workspace_id,kind)
        VALUES ($1,$2,'operator_env')",
    )
    .bind(w.agent)
    .bind(w.ws)
    .execute(&w.db)
    .await
    .unwrap();
    w.with_env(momo_app_pool().await, "https://local.example/v1")
        .await;
    let first = w.get().await;
    assert_eq!(keys(&first), ["host:local.example"]);
    assert_eq!(first["recipients"][0]["companyUnknown"], true);
    for (name, key) in [
        ("anthropic", "company:anthropic"),
        ("openai-codex", KEY),
        ("other", "host:local.example+other"),
        ("another", "host:local.example+another"),
    ] {
        sqlx::query("UPDATE agent_provider_pin SET model_provider=$2,model_id='model' WHERE agent_member_id=$1")
            .bind(w.agent).bind(name).execute(&w.db).await.unwrap();
        let read = w.get().await;
        assert_eq!(keys(&read), [key]);
        assert_eq!(
            read["recipients"][0]["companyUnknown"],
            key.starts_with("host:")
        );
        assert_eq!(read["recipients"][0]["allowed"], Value::Null);
        w.put(answers(vec![choice(key, true, Value::Null)]), 200)
            .await;
    }
    assert_eq!(w.get().await["disconnected"].as_array().unwrap().len(), 3);
}

async fn worker_on(w: &World) -> bool {
    let mut tx = w.db.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE momo_worker")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let result = is_on(&mut tx, w.ws).await.unwrap();
    tx.rollback().await.unwrap();
    result
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn installation_time_is_sticky_and_phase_requires_both_rows() {
    let w = World::new().await;
    let old = World::with_keys(true).await;
    assert!(worker_on(&w).await);
    assert!(!worker_on(&old).await);
    assert_eq!(old.get().await["mode"], "off");
    for start in [true, false] {
        assert!(
            AiConsentSettings::at_start(&momo_app_pool().await, start)
                .await
                .unwrap()
                .enabled
        );
        assert!(worker_on(&w).await);
        assert_eq!(w.get().await["mode"], "on");
    }
    for (space, requested) in [
        (None, w.ws),
        (Some(old.ws), w.ws),
        (Some(w.ws), Uuid::new_v4()),
    ] {
        let mut tx = w.db.begin().await.unwrap();
        sqlx::query("SET LOCAL ROLE momo_worker")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
            .bind(space.map(|s| s.to_string()).unwrap_or_default())
            .execute(&mut *tx)
            .await
            .unwrap();
        assert!(is_on(&mut tx, requested).await.is_err());
        tx.rollback().await.unwrap();
    }
    let mut tx = w.db.begin().await.unwrap();
    sqlx::query("REVOKE SELECT ON ai_consent_installation FROM momo_consent_definer")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(is_on(&mut tx, w.ws).await.is_err());
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn no_downgrade_or_clearing_the_date() {
    let w = World::new().await;
    let old = World::with_keys(true).await;
    old.ask().await;
    for (world, change) in [
        (&w, "ai_consent_mode='off'"),
        (
            &w,
            "ai_consent_mode='asking', ai_consent_on_at=now()+interval '2 days'",
        ),
        (&old, "ai_consent_mode='on', ai_consent_on_at=NULL"),
        (&old, "ai_consent_mode='off', ai_consent_on_at=NULL"),
        (&old, "ai_consent_on_at=ai_consent_on_at+interval '1 day'"),
    ] {
        let mut tx = world.db.begin().await.unwrap();
        sqlx::query("SET LOCAL ROLE momo_app")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
            .bind(world.ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let err = sqlx::query(&format!("UPDATE workspace SET {change} WHERE id=$1"))
            .bind(world.ws)
            .execute(&mut *tx)
            .await
            .unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("23514")
        );
        tx.rollback().await.unwrap();
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn off_refuses_answers_and_get_does_not_queue_on_workspace() {
    let w = World::with_keys(true).await;
    for yes in [true, false] {
        assert_eq!(
            w.put(both(yes), 409).await["error"]["code"],
            "ai_consent_not_started"
        );
    }
    assert_eq!(w.count().await, 0);
    for mode in ["off", "asking"] {
        if mode == "asking" {
            w.ask().await;
        }
        let mut tx = w.db.begin().await.unwrap();
        sqlx::query("SELECT id FROM workspace WHERE id=$1 FOR UPDATE")
            .bind(w.ws)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT member_id FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2 FOR UPDATE")
            .bind(w.ws).bind(w.me).fetch_one(&mut *tx).await.unwrap();
        let read = tokio::time::timeout(std::time::Duration::from_secs(3), w.get()).await;
        tx.rollback().await.unwrap();
        assert_eq!(read.unwrap()["mode"], mode);
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn schedule_can_only_move_earlier_and_audit_has_no_choices() {
    let w = World::with_keys(true).await;
    for days in [-1, 0, 91] {
        w.request(SCHEDULE, &w.admin, Some(json!({"onAt":date(days)})), 400)
            .await;
    }
    let first = w.ask().await;
    w.request(SCHEDULE, &w.admin, Some(json!({"onAt":date(91)})), 400)
        .await;
    let earlier = date(2);
    for _ in 0..2 {
        let changed = w
            .request(SCHEDULE, &w.admin, Some(json!({"onAt":earlier})), 200)
            .await;
        assert_eq!(changed["onAt"], earlier);
    }
    w.request(SCHEDULE, &w.admin, Some(json!({"onAt":first["onAt"]})), 409)
        .await;
    let rows: Vec<(Uuid, Value)> = sqlx::query_as("SELECT actor_member_id, detail FROM audit_log
        WHERE workspace_id=$1 AND action='ai_consent.scheduled' AND created_at IS NOT NULL ORDER BY created_at")
        .bind(w.ws).fetch_all(&w.db).await.unwrap();
    assert_eq!(rows.len(), 2);
    for ((actor, detail), at) in rows
        .into_iter()
        .zip([first["onAt"].clone(), json!(earlier)])
    {
        assert_eq!(actor, w.owner);
        assert_eq!(
            detail,
            json!({"schema":"momo.ai_consent.scheduled.v1","onAt":at})
        );
    }
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn reconnect_does_not_reuse_consent() {
    let w = World::empty(false).await;
    let agent = seed_hosted_agent(&w.db, w.ws, w.owner, "outside", &[], true, false).await;
    let key = w.get().await["recipients"][0]["key"]
        .as_str()
        .unwrap()
        .to_owned();
    w.put(answers(vec![choice(&key, true, Value::Null)]), 200)
        .await;
    let previous: Uuid = key.strip_prefix("connection:").unwrap().parse().unwrap();
    let mut tx = w.db.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id',$1,true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let start = momo_auth::start_hosted_disconnect_in_tx(&mut tx, w.ws, previous, w.owner, &[])
        .await
        .unwrap();
    let momo_auth::HostedDisconnectStart::Applied(started) = start else {
        panic!("연결 해제를 시작해야 해요.");
    };
    for artifact in started.artifacts.iter().filter(|a| !a.resolved) {
        let disposition = if artifact.kind == "secret" {
            "revoke"
        } else {
            "delete"
        };
        let ack = momo_auth::acknowledge_hosted_artifact_in_tx(
            &mut tx,
            w.ws,
            previous,
            momo_auth::HostedArtifactAcknowledgement {
                artifact_id: artifact.id,
                actor_member_id: w.owner,
                current_status: "absent",
                disposition: Some(disposition),
                evidence: Some("isolated fixture"),
            },
        )
        .await
        .unwrap();
        assert!(matches!(ack, momo_auth::HostedArtifactAck::Applied(_)));
    }
    let done = momo_auth::complete_hosted_disconnect_in_tx(&mut tx, w.ws, previous)
        .await
        .unwrap();
    assert!(matches!(
        done,
        momo_auth::HostedDisconnectCompletion::Applied(_)
    ));
    tx.commit().await.unwrap();
    assert!(keys(&w.get().await).is_empty());
    let (id, _) = seed_connection(&w.db, w.ws, agent.id, w.owner, &[], true).await;
    assert_ne!(id, previous);
    sqlx::query(
        "UPDATE agent_profile SET paused=false WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(w.ws)
    .bind(agent.id)
    .execute(&w.db)
    .await
    .unwrap();
    let read = w.get().await;
    assert_eq!(keys(&read), [format!("connection:{id}")]);
    assert_eq!(read["recipients"][0]["allowed"], Value::Null);
    assert_eq!(read["disconnected"][0]["key"], key);
    assert_eq!(read["disconnected"][0]["allowed"], true);
}
