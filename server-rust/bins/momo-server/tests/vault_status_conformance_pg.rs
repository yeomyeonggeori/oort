//! #6484 (ADR-0228 D5 · 로3 · ADR-0229 R35 · R42 · R46) — role-scoped read-only
//! vault status (`GET /v1/workspaces/{ws}/vault/status`) on the real Axum router
//! against an isolated PostgreSQL 18 `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `three_roles_and_two_workspaces_enforce_strict_scope_and_tenant_boundaries` | installation rows only for installation operators; workspace rows only for workspace owners/admins (operator-only gets 0 workspace rows, admin-only gets 0 installation rows); personal rows & aliases only for self; 0 cross-workspace rows/counts; guests, suspended members, agents, dev tokens refused appropriately | drop `is_installation_operator` / `is_workspace_admin` / `owner_member_id = $2` / `workspace_scope` / `FullPersonSession` / `label` exclusion |
//! | `no_data_no_permission_and_real_zero_are_distinct_on_empty_installation_and_workspace` | `no_data`, `no_permission`, and `empty` (real 0 count) appear as three distinct states; 0 `empty` rows without `source`/`checkedAtMs`; 0 `lastUsedAtMs == issuedAtMs` | collapse `no_data` into `empty`, omit `source`/`checkedAtMs`, or substitute `issuedAtMs` for `lastUsedAtMs` |
//! | `hundred_http_reads_perform_zero_decryptions_zero_http_zero_db_writes_and_zero_secret_leaks` | 100 consecutive HTTP GET calls across all three roles trigger 0 `open_bearer` calls, 0 `ProviderProbe` calls, 0 DB table mutations, and 0 plaintext/tail/fingerprint occurrences in responses and server tracing logs | call `decrypt_link`/`open_bearer`, dial `provider_probe`, write an audit/table row, or log/echo secret/fingerprint |

mod common;

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use common::serve_state_with_connect_info;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_provider_probe::{ProbeReport, ProbeTarget, ProviderProbe};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SettingsConfig,
};
use momo_server::AppState;
use momo_settings::{key_fingerprint, open_bearer_call_count, seal_bearer};
use momo_test_support::{ensure_schema_and_roles_pg_env, momo_app_pool_with_max, superuser_pool};
use serde_json::Value;
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "vault-status-pg-conformance-signing-secret";
const MASTER_KEY: &str = "vault-status-pg-conformance-master-6484";
const PRIMARY_SECRET: &str = "sk-live-vault6484-primary-aaaa1111bbbb2222";
const BACKUP_SECRET: &str = "sk-live-vault6484-backup-cccc3333dddd4444";
const ENV_SECRET: &str = "sk-live-vault6484-env-eeee5555ffff6666";
const ALICE_KEY_SECRET: &str = "sk-live-vault6484-alice-1111aaaa2222bbbb";
const BOB_KEY_SECRET: &str = "sk-live-vault6484-bob-3333cccc4444dddd";
const CAROL_KEY_SECRET: &str = "sk-live-vault6484-carol-5555eeee6666ffff";
// 살아 있는 개인 키의 지문은 설치 전체에서 하나뿐이라(유일 제약), 시험마다 다른 비밀을 쓴다.
const DAVE_KEY_SECRET: &str = "sk-live-vault6484-dave-7777ffff8888eeee";

const ALICE_ALIAS: &str = "alice-private-alias-6484";
const BOB_ALIAS: &str = "bob-private-alias-6484";
const CAROL_WS2_ALIAS: &str = "carol-ws2-private-alias-6484";
const WS2_ENDPOINT: &str = "ws2-secret-provider.example.test";
const DISABLED_BACKUP_ENDPOINT: &str = "disabled-installation-backup.example.test";

struct CountingProbe {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl ProviderProbe for CountingProbe {
    async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
        self.calls.fetch_add(1, Ordering::SeqCst);
        panic!("vault status endpoint must never invoke ProviderProbe / outbound HTTP");
    }
}

#[derive(Clone)]
struct BufferWriter(Arc<Mutex<Vec<u8>>>);

struct GuardWriter(Arc<Mutex<Vec<u8>>>);

impl io::Write for GuardWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().expect("log lock").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for BufferWriter {
    type Writer = GuardWriter;

    fn make_writer(&'a self) -> Self::Writer {
        GuardWriter(self.0.clone())
    }
}

async fn start_server(
    pool: PgPool,
    platform_admin_emails: Vec<String>,
    env_provider: momo_settings::ProviderConfig,
    probe: Arc<CountingProbe>,
) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        provider_link_master_key: Some(MASTER_KEY.to_string()),
        env_provider,
        platform_admin_emails,
        environment: "local".to_string(),
    })
    .with_provider_probe(probe)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "vault-status-pg-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: false,
        ..AgentPortConfig::default()
    });
    serve_state_with_connect_info(state).await
}

async fn insert_workspace(pool: &PgPool, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $2)")
        .bind(id)
        .bind(format!("{tag}-{}", id.simple()))
        .execute(pool)
        .await
        .expect("workspace");
    id
}

async fn insert_human(
    pool: &PgPool,
    workspace: Uuid,
    name: &str,
    email: &str,
    role: &str,
    scopes: &[String],
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(name)
    .bind(format!("h-{}", id.simple()))
    .execute(pool)
    .await
    .expect("human member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1, $2, $3, true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(email)
    .execute(pool)
    .await
    .expect("human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, $3::text::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(pool)
    .await
    .expect("workspace_membership");
    let jwt = momo_auth::sign_access(id, workspace, scopes, TEST_JWT_SECRET)
        .expect("sign")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1, 'session', $2, digest($3::text, 'sha256'), $4, 'vault-status-pg')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .bind(scopes)
    .execute(pool)
    .await
    .expect("session token");
    (id, jwt)
}

struct SeedPersonalKey<'a> {
    workspace: Uuid,
    owner: Uuid,
    issued_by: Uuid,
    format: &'a str,
    base_url: &'a str,
    secret: &'a str,
    label: Option<&'a str>,
    revoked: bool,
}

async fn insert_personal_key(pool: &PgPool, seed: SeedPersonalKey<'_>) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let sealed = seal_bearer(seed.secret, MASTER_KEY).expect("seal personal key");
    let fp = key_fingerprint(seed.secret, MASTER_KEY);
    sqlx::query(
        "INSERT INTO personal_provider_link \
         (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
          key_fingerprint, label, issued_by, revoked_at, revoked_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, \
                 CASE WHEN $10 THEN now() ELSE NULL END, \
                 CASE WHEN $10 THEN $9 ELSE NULL END)",
    )
    .bind(id)
    .bind(seed.workspace)
    .bind(seed.owner)
    .bind(seed.format)
    .bind(seed.base_url)
    .bind(sealed)
    .bind(&fp)
    .bind(seed.label)
    .bind(seed.issued_by)
    .bind(seed.revoked)
    .execute(pool)
    .await
    .expect("personal_provider_link");
    (id, fp)
}

async fn clear_global_provider_tables(su: &PgPool) {
    sqlx::query("DELETE FROM provider_link_chain")
        .execute(su)
        .await
        .expect("clear provider_link_chain");
    sqlx::query("DELETE FROM provider_link")
        .execute(su)
        .await
        .expect("clear provider_link");
}

async fn get_vault_status(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    token: &str,
) -> (u16, Value, String) {
    let resp = http
        .get(format!("{base}/v1/workspaces/{workspace}/vault/status"))
        .bearer_auth(token)
        .send()
        .await
        .expect("send vault status");
    let status = resp.status().as_u16();
    let raw = resp.text().await.expect("response body");
    let json: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    (status, json, raw)
}

fn assert_state_and_provenance_invariants(json: &Value) {
    for section_name in ["installation", "workspace", "personal"] {
        let section = &json["sections"][section_name];
        match section["status"].as_str().expect("section status") {
            "no_permission" => {
                assert!(section["source"].is_null());
                assert!(section["checkedAtMs"].is_null());
                assert_eq!(section["rows"].as_array().expect("rows").len(), 0);
            }
            "ok" => {
                assert!(section["source"].as_str().is_some_and(|s| !s.is_empty()));
                assert!(section["checkedAtMs"].as_i64().is_some_and(|t| t > 0));
            }
            other => panic!("unexpected section status `{other}`"),
        }
        for row in section["rows"].as_array().expect("rows") {
            match row["status"].as_str().expect("row status") {
                "ok" | "empty" => {
                    assert!(
                        row["source"].as_str().is_some_and(|s| !s.is_empty()),
                        "ok/empty row must carry source: {row}"
                    );
                    assert!(
                        row["checkedAtMs"].as_i64().is_some_and(|t| t > 0),
                        "ok/empty row must carry checkedAtMs: {row}"
                    );
                    assert!(!row["value"].is_null(), "ok/empty row must carry value");
                }
                "no_data" => {
                    assert!(row["source"].is_null());
                    assert!(row["checkedAtMs"].is_null());
                    assert!(row["value"].is_null());
                }
                other => panic!("unexpected row status `{other}`"),
            }
        }
    }
}

/// 키 끝자리 힌트(끝 네 글자)가 응답의 문자열 값에 실리지 않는다. 숫자 값(확인 시각)과 UUID 꼴 문자열에는 같은
/// 숫자 넷이 우연히 설 수 있어서, 날 문자열 전체를 네 글자로 훑으면 비밀과 무관하게 빨개진다.
fn assert_no_key_tail_hints(value: &serde_json::Value) {
    const TAILS: [&str; 7] = ["2222", "4444", "6666", "bbbb", "dddd", "ffff", "eeee"];
    match value {
        serde_json::Value::String(text) => {
            if Uuid::parse_str(text).is_ok() {
                return;
            }
            for tail in TAILS {
                assert!(
                    !text.contains(tail),
                    "key tail hint `{tail}` leaked in a string value"
                );
            }
        }
        serde_json::Value::Array(items) => items.iter().for_each(assert_no_key_tail_hints),
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                for tail in TAILS {
                    assert!(
                        !key.contains(tail),
                        "key tail hint `{tail}` leaked in a field name"
                    );
                }
                assert_no_key_tail_hints(item);
            }
        }
        _ => {}
    }
}

fn assert_no_secrets_or_fingerprints(raw: &str, fingerprints: &[String]) {
    for secret in [
        MASTER_KEY,
        PRIMARY_SECRET,
        BACKUP_SECRET,
        ENV_SECRET,
        ALICE_KEY_SECRET,
        BOB_KEY_SECRET,
        CAROL_KEY_SECRET,
        DAVE_KEY_SECRET,
        // 비밀의 끝 여덟 글자. 날 문자열 전체에서 찾아도 우연히 맞을 일이 없는 길이다.
        "bbbb2222",
        "dddd4444",
        "ffff6666",
        "2222bbbb",
        "4444dddd",
        "6666ffff",
        "8888eeee",
    ] {
        assert!(!raw.contains(secret), "secret needle `{secret}` leaked");
    }
    // 끝 네 글자(키 끝자리 힌트)는 JSON의 문자열 값에서만 찾는다 — 아래 도우미의 까닭 참고.
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) {
        assert_no_key_tail_hints(&value);
    }
    for fp in fingerprints {
        assert!(!raw.contains(fp), "fingerprint `{fp}` leaked");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn three_roles_and_two_workspaces_enforce_strict_scope_and_tenant_boundaries() {
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(16).await;
    clear_global_provider_tables(&su).await;

    let ws1 = insert_workspace(&su, "vault-ws1").await;
    let ws2 = insert_workspace(&su, "vault-ws2").await;

    let combined_email = format!("ops-owner-{}@vault.test", Uuid::new_v4().simple());
    let (combined_owner, combined_jwt) =
        insert_human(&su, ws1, "운영자겸주인", &combined_email, "owner", &[]).await;
    let (pure_operator, pure_op_jwt) = insert_human(
        &su,
        ws1,
        "운영자단독",
        &format!("pure-op-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &["platform:read".to_string()],
    )
    .await;
    let (_ws1_admin, ws1_admin_jwt) = insert_human(
        &su,
        ws1,
        "공간관리자",
        &format!("ws1-admin-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    let (alice, alice_jwt) = insert_human(
        &su,
        ws1,
        "앨리스",
        &format!("alice-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    let (bob, bob_jwt) = insert_human(
        &su,
        ws1,
        "밥",
        &format!("bob-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    let (_guest, guest_jwt) = insert_human(
        &su,
        ws1,
        "게스트",
        &format!("guest-{}@vault.test", Uuid::new_v4().simple()),
        "guest",
        &["platform:read".to_string()],
    )
    .await;
    let (suspended, suspended_jwt) = insert_human(
        &su,
        ws1,
        "정지멤버",
        &format!("suspended-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1 AND workspace_id = $2")
        .bind(suspended)
        .bind(ws1)
        .execute(&su)
        .await
        .expect("suspend member");

    let (ws2_owner, _ws2_owner_jwt) = insert_human(
        &su,
        ws2,
        "타공간주인",
        &format!("ws2-owner-{}@vault.test", Uuid::new_v4().simple()),
        "owner",
        &[],
    )
    .await;
    let (carol, _carol_jwt) = insert_human(
        &su,
        ws2,
        "캐롤",
        &format!("carol-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    // Seed installation primary + 1 enabled v1 backup + 1 disabled unknown-format backup.
    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    let sealed_backup = seal_bearer(BACKUP_SECRET, MASTER_KEY).expect("seal backup");
    sqlx::query(
        "INSERT INTO provider_link(id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES(true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(&sealed_primary)
    .bind(combined_owner)
    .execute(&su)
    .await
    .expect("insert provider_link");
    sqlx::query(
        "INSERT INTO provider_link_chain(position, base_url, bearer_ciphertext, mode, enabled, updated_by) \
         VALUES (1, 'https://api.anthropic.com/v1', $1, 'external-hermes', true, $2), \
                (2, $3, $4, 'external-hermes', false, $2)",
    )
    .bind(&sealed_backup)
    .bind(combined_owner)
    .bind(format!("https://{DISABLED_BACKUP_ENDPOINT}/v1"))
    .bind(vec![0x02u8, 0xaa, 0xbb, 0xcc])
    .execute(&su)
    .await
    .expect("insert provider_link_chain");

    let (_, fp_alice) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws1,
            owner: alice,
            issued_by: combined_owner,
            format: "openai",
            base_url: "https://api.openai.com/v1",
            secret: ALICE_KEY_SECRET,
            label: Some(ALICE_ALIAS),
            revoked: false,
        },
    )
    .await;
    let (_, fp_bob) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws1,
            owner: bob,
            issued_by: combined_owner,
            format: "anthropic",
            base_url: "https://api.anthropic.com/v1",
            secret: BOB_KEY_SECRET,
            label: Some(BOB_ALIAS),
            revoked: true,
        },
    )
    .await;
    let ws2_base_url = format!("https://{WS2_ENDPOINT}/v1");
    let (_, fp_carol) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws2,
            owner: carol,
            issued_by: ws2_owner,
            format: "openai",
            base_url: &ws2_base_url,
            secret: CAROL_KEY_SECRET,
            label: Some(CAROL_WS2_ALIAS),
            revoked: false,
        },
    )
    .await;
    let fingerprints = vec![fp_alice, fp_bob, fp_carol];

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    let base = start_server(
        app,
        vec![combined_email.to_ascii_lowercase()],
        momo_settings::ProviderConfig {
            mode: momo_settings::ProviderMode::ExternalHermes,
            base_url: "https://env.example.test/v1".into(),
            bearer: ENV_SECRET.into(),
            allow_local_loopback: false,
        },
        probe.clone(),
    )
    .await;
    let http = reqwest::Client::new();

    // 1. Pure operator (platform:read + Member): installation OK, workspace = 0 rows, personal = own only.
    let (st, op_json, op_raw) = get_vault_status(&http, &base, ws1, &pure_op_jwt).await;
    assert_eq!(st, 200, "{op_raw}");
    assert_state_and_provenance_invariants(&op_json);
    assert_eq!(op_json["viewer"]["memberId"], pure_operator.to_string());
    assert_eq!(op_json["viewer"]["isInstallationOperator"], true);
    assert_eq!(op_json["viewer"]["isWorkspaceAdmin"], false);
    assert_eq!(op_json["sections"]["installation"]["status"], "ok");
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["totalSealed"],
        3
    );
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["legacyV1"],
        2
    );
    assert_eq!(
        op_json["sections"]["installation"]["rows"][1]["value"]["unknownFormat"],
        1
    );
    assert_eq!(op_json["sections"]["workspace"]["status"], "no_permission");
    assert_eq!(
        op_json["sections"]["workspace"]["rows"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        op_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert!(!op_raw.contains(ALICE_ALIAS));
    assert!(!op_raw.contains(BOB_ALIAS));
    assert!(!op_raw.contains(CAROL_WS2_ALIAS));
    assert!(!op_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&op_raw, &fingerprints);

    // 2. Workspace Admin ONLY: installation = 0 rows, workspace OK (no personal aliases, no disabled backups, no WS2).
    let (st, adm_json, adm_raw) = get_vault_status(&http, &base, ws1, &ws1_admin_jwt).await;
    assert_eq!(st, 200, "{adm_raw}");
    assert_state_and_provenance_invariants(&adm_json);
    assert_eq!(adm_json["viewer"]["isInstallationOperator"], false);
    assert_eq!(adm_json["viewer"]["isWorkspaceAdmin"], true);
    assert_eq!(
        adm_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        adm_json["sections"]["installation"]["rows"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(adm_json["sections"]["workspace"]["status"], "ok");
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][0]["value"]["totalCount"], 2,
        "only primary + enabled backup are visible to workspace admin"
    );
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][1]["value"]["activeCount"],
        1
    );
    assert_eq!(
        adm_json["sections"]["workspace"]["rows"][1]["value"]["revokedCount"],
        1
    );
    for item in adm_json["sections"]["workspace"]["rows"][1]["value"]["items"]
        .as_array()
        .unwrap()
    {
        assert!(item.get("alias").is_none());
        assert!(item.get("label").is_none());
        assert!(item.get("billingAccount").is_none());
        assert!(item.get("appName").is_none());
    }
    assert!(!adm_raw.contains(DISABLED_BACKUP_ENDPOINT));
    assert!(!adm_raw.contains(ALICE_ALIAS));
    assert!(!adm_raw.contains(BOB_ALIAS));
    assert!(!adm_raw.contains(CAROL_WS2_ALIAS));
    assert!(!adm_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&adm_raw, &fingerprints);

    // 3. Combined operator + owner: gets BOTH installation AND workspace, still 0 personal aliases of others & 0 WS2.
    let (st, comb_json, comb_raw) = get_vault_status(&http, &base, ws1, &combined_jwt).await;
    assert_eq!(st, 200, "{comb_raw}");
    assert_state_and_provenance_invariants(&comb_json);
    assert_eq!(comb_json["sections"]["installation"]["status"], "ok");
    assert_eq!(comb_json["sections"]["workspace"]["status"], "ok");
    assert!(!comb_raw.contains(ALICE_ALIAS));
    assert!(!comb_raw.contains(BOB_ALIAS));
    assert!(!comb_raw.contains(CAROL_WS2_ALIAS));
    assert!(!comb_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&comb_raw, &fingerprints);

    // 4. Member Alice: installation = no_permission (0 rows), workspace = no_permission (0 rows),
    //    personal = Alice's active key ONLY (with Alice's alias and lastUsedAtMs == null).
    let (st, alice_json, alice_raw) = get_vault_status(&http, &base, ws1, &alice_jwt).await;
    assert_eq!(st, 200, "{alice_raw}");
    assert_state_and_provenance_invariants(&alice_json);
    assert_eq!(
        alice_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        alice_json["sections"]["workspace"]["status"],
        "no_permission"
    );
    let alice_row = &alice_json["sections"]["personal"]["rows"][0];
    assert_eq!(alice_row["status"], "ok");
    assert_eq!(alice_row["value"]["activeCount"], 1);
    assert_eq!(alice_row["value"]["revokedCount"], 0);
    let alice_item = &alice_row["value"]["items"][0];
    assert_eq!(alice_item["alias"], ALICE_ALIAS);
    assert_eq!(alice_item["status"], "active");
    assert!(alice_item["lastUsedAtMs"].is_null());
    assert_ne!(alice_item["lastUsedAtMs"], alice_item["issuedAtMs"]);
    assert!(!alice_raw.contains(BOB_ALIAS));
    assert!(!alice_raw.contains(CAROL_WS2_ALIAS));
    assert!(!alice_raw.contains(WS2_ENDPOINT));
    assert_no_secrets_or_fingerprints(&alice_raw, &fingerprints);

    // 5. Member Bob: sees only Bob's revoked key with Bob's alias.
    let (st, bob_json, bob_raw) = get_vault_status(&http, &base, ws1, &bob_jwt).await;
    assert_eq!(st, 200, "{bob_raw}");
    assert_state_and_provenance_invariants(&bob_json);
    let bob_item = &bob_json["sections"]["personal"]["rows"][0]["value"]["items"][0];
    assert_eq!(bob_item["alias"], BOB_ALIAS);
    assert_eq!(bob_item["status"], "revoked");
    assert!(bob_item["lastUsedAtMs"].is_null());
    assert!(!bob_raw.contains(ALICE_ALIAS));
    assert_no_secrets_or_fingerprints(&bob_raw, &fingerprints);

    // 6. Guest (even with platform:read): NEVER gets installation or workspace rows.
    let (st, guest_json, guest_raw) = get_vault_status(&http, &base, ws1, &guest_jwt).await;
    assert_eq!(st, 200, "{guest_raw}");
    assert_state_and_provenance_invariants(&guest_json);
    assert_eq!(guest_json["viewer"]["isInstallationOperator"], false);
    assert_eq!(guest_json["viewer"]["isWorkspaceAdmin"], false);
    assert_eq!(
        guest_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        guest_json["sections"]["workspace"]["status"],
        "no_permission"
    );

    // 7. Cross-workspace request: WS1 operator/admin/member calling WS2 -> 403, 0 WS2 leakage.
    for token in [&pure_op_jwt, &ws1_admin_jwt, &alice_jwt] {
        let (st, _, raw) = get_vault_status(&http, &base, ws2, token).await;
        assert_eq!(st, 403, "cross-workspace read must be 403: {raw}");
        assert!(!raw.contains(CAROL_WS2_ALIAS));
        assert!(!raw.contains(WS2_ENDPOINT));
    }

    // 8. Suspended member -> 403; unauthenticated -> 401.
    let (st, _, _) = get_vault_status(&http, &base, ws1, &suspended_jwt).await;
    assert_eq!(st, 403, "suspended member must be refused");
    let unauth = http
        .get(format!("{base}/v1/workspaces/{ws1}/vault/status"))
        .send()
        .await
        .expect("unauth");
    assert_eq!(unauth.status().as_u16(), 401);

    assert_eq!(probe.calls.load(Ordering::SeqCst), 0);
    clear_global_provider_tables(&su).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn no_data_no_permission_and_real_zero_are_distinct_on_empty_installation_and_workspace() {
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(16).await;
    clear_global_provider_tables(&su).await;

    let ws = insert_workspace(&su, "vault-empty").await;
    let owner_email = format!("empty-owner-{}@vault.test", Uuid::new_v4().simple());
    let (_owner, owner_jwt) = insert_human(&su, ws, "오너", &owner_email, "owner", &[]).await;
    let (_member, member_jwt) = insert_human(
        &su,
        ws,
        "멤버",
        &format!("empty-member-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    // Default ProviderConfig carries placeholder bearer -> key_configured() == false -> real 0 keys.
    let base = start_server(
        app,
        vec![owner_email.to_ascii_lowercase()],
        momo_settings::ProviderConfig::default(),
        probe,
    )
    .await;
    let http = reqwest::Client::new();

    let (st, owner_json, owner_raw) = get_vault_status(&http, &base, ws, &owner_jwt).await;
    assert_eq!(st, 200, "{owner_raw}");
    assert_state_and_provenance_invariants(&owner_json);
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][1]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["installation"]["rows"][2]["status"],
        "no_data"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][1]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["workspace"]["rows"][2]["status"],
        "no_data"
    );
    assert_eq!(
        owner_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        owner_json["sections"]["personal"]["rows"][1]["status"],
        "no_data"
    );

    let (st, member_json, member_raw) = get_vault_status(&http, &base, ws, &member_jwt).await;
    assert_eq!(st, 200, "{member_raw}");
    assert_state_and_provenance_invariants(&member_json);
    assert_eq!(
        member_json["sections"]["installation"]["status"],
        "no_permission"
    );
    assert_eq!(
        member_json["sections"]["workspace"]["status"],
        "no_permission"
    );
    assert_eq!(
        member_json["sections"]["personal"]["rows"][0]["status"],
        "empty"
    );
    assert_eq!(
        member_json["sections"]["personal"]["rows"][1]["status"],
        "no_data"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0228 로3)"]
async fn hundred_http_reads_perform_zero_decryptions_zero_http_zero_db_writes_and_zero_secret_leaks(
) {
    ensure_schema_and_roles_pg_env();
    let su = superuser_pool().await;
    let app = momo_app_pool_with_max(16).await;
    clear_global_provider_tables(&su).await;

    let ws = insert_workspace(&su, "vault-100").await;
    let owner_email = format!("ops100-{}@vault.test", Uuid::new_v4().simple());
    let (owner, owner_jwt) = insert_human(&su, ws, "운영자", &owner_email, "owner", &[]).await;
    let (_admin, admin_jwt) = insert_human(
        &su,
        ws,
        "관리자",
        &format!("adm100-{}@vault.test", Uuid::new_v4().simple()),
        "admin",
        &[],
    )
    .await;
    let (member, member_jwt) = insert_human(
        &su,
        ws,
        "멤버",
        &format!("mem100-{}@vault.test", Uuid::new_v4().simple()),
        "member",
        &[],
    )
    .await;

    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    sqlx::query(
        "INSERT INTO provider_link(id, base_url, bearer_ciphertext, mode, updated_by) \
         VALUES(true, 'https://api.openai.com/v1', $1, 'external-hermes', $2)",
    )
    .bind(&sealed_primary)
    .bind(owner)
    .execute(&su)
    .await
    .expect("provider_link");
    let (_, fp) = insert_personal_key(
        &su,
        SeedPersonalKey {
            workspace: ws,
            owner: member,
            issued_by: owner,
            format: "openai",
            base_url: "https://api.openai.com/v1",
            secret: DAVE_KEY_SECRET,
            label: Some(ALICE_ALIAS),
            revoked: false,
        },
    )
    .await;

    let probe = Arc::new(CountingProbe {
        calls: AtomicUsize::new(0),
    });
    let log_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let subscriber = tracing_subscriber::fmt()
        .with_writer(BufferWriter(log_buf.clone()))
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    let base = start_server(
        app,
        vec![owner_email.to_ascii_lowercase()],
        momo_settings::ProviderConfig {
            mode: momo_settings::ProviderMode::ExternalHermes,
            base_url: "https://env.example.test/v1".into(),
            bearer: ENV_SECRET.into(),
            allow_local_loopback: false,
        },
        probe.clone(),
    )
    .await;
    let http = reqwest::Client::new();

    // Flush pg_stat_user_tables and snapshot write counters + key row states before 100 reads.
    let _ = sqlx::query("SELECT pg_stat_force_next_flush()")
        .execute(&su)
        .await;
    let writes_before: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint \
           FROM pg_stat_user_tables",
    )
    .fetch_one(&su)
    .await
    .expect("pg_stat_user_tables before");
    let audit_before: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log")
        .fetch_one(&su)
        .await
        .expect("audit_log before");
    let outbox_before: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM outbox")
        .fetch_one(&su)
        .await
        .expect("outbox before");
    let opens_before = open_bearer_call_count();

    let tokens = [&owner_jwt, &admin_jwt, &member_jwt];
    for i in 0..100usize {
        let token = tokens[i % tokens.len()];
        let (st, json, raw) = get_vault_status(&http, &base, ws, token).await;
        assert_eq!(st, 200, "iteration {i}: {raw}");
        assert_state_and_provenance_invariants(&json);
        assert_no_secrets_or_fingerprints(&raw, std::slice::from_ref(&fp));
    }

    let opens_after = open_bearer_call_count();
    let _ = sqlx::query("SELECT pg_stat_force_next_flush()")
        .execute(&su)
        .await;
    let writes_after: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint \
           FROM pg_stat_user_tables",
    )
    .fetch_one(&su)
    .await
    .expect("pg_stat_user_tables after");
    let audit_after: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log")
        .fetch_one(&su)
        .await
        .expect("audit_log after");
    let outbox_after: i64 = sqlx::query_scalar("SELECT count(*)::bigint FROM outbox")
        .fetch_one(&su)
        .await
        .expect("outbox after");

    assert_eq!(
        opens_after - opens_before,
        0,
        "100 vault reads must perform 0 envelope decryptions"
    );
    assert_eq!(
        probe.calls.load(Ordering::SeqCst),
        0,
        "100 vault reads must perform 0 outbound provider HTTP calls"
    );
    assert_eq!(
        writes_after - writes_before,
        0,
        "100 vault reads must perform 0 database tuple writes"
    );
    assert_eq!(audit_after - audit_before, 0, "0 audit rows written");
    assert_eq!(outbox_after - outbox_before, 0, "0 outbox rows written");

    let logs = String::from_utf8_lossy(&log_buf.lock().expect("log lock")).to_string();
    assert_no_secrets_or_fingerprints(&logs, std::slice::from_ref(&fp));

    clear_global_provider_tables(&su).await;
}
