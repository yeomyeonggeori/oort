//! #6695 (ADR-0216 D3 · 증보 D16) — per-workspace developer-access switch (`admins` | `members` |
//! `off`) and allowed scope ceiling (`allowedScopes`) proved over the real router on an isolated
//! PostgreSQL 18 (`momo_app`, NOBYPASSRLS).
//!
//! `#[ignore]`: needs `DATABASE_URL` pointing to an isolated pgvector/pg18 superuser DB, run with
//! `--test-threads=1`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:<pw>@127.0.0.1:<port>/momo \
//!   cargo test -p momo-server --test dev_access_policy_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `untouched_workspace_defaults_to_members_uncapped_and_switch_applies_on_next_request` | AC-1, AC-2, AC-9, AC-11, AC-12 · ADR-0216 증보 D13: absent row = `members` + all scopes + guests allowed (a guest reads only); dynamic switch applies on next request; non-admin never sees others' credentials | switch reverts to fixed `DEV_FIXED_POLICY`, or read route exposes others' credentials |
//! | `only_owner_or_admin_full_app_session_can_update_policy` | AC-3: every non-admin / non-full-human credential (member, guest, agent, dev token, push_fetch, push_action, general settings PATCH) is refused; owner/admin full session succeeds | any wrong credential or general settings route can mutate the switch/cap |
//! | `narrowing_or_disabling_switch_atomically_revokes_affected_tokens_and_never_revives_them` | AC-4, AC-11: narrowing (`members -> admins`, `admins -> off`) revokes affected cards, login access+refresh lineages, and pending browser logins in the same tx; re-widening never revives them | narrowing revocation is removed or tokens revive on re-widen |
//! | `scope_cap_enforced_on_create_rest_human_mcp_whoami_and_restores_on_widen` | AC-5, AC-6, AC-7, AC-11: `dev:identity` non-cappable (400); create returns 400 `dev_scope_capped`; existing token stays live, REST returns 403 `dev_scope_capped`, human MCP hides and refuses capped tool, `whoami` reports `scopes` + `cappedScopes`; widening restores next request | use-time scope-cap check is removed, MCP ignores effective scopes, or `whoami` omits `cappedScopes` |
//! | `browser_login_approve_and_code_exchange_enforce_scope_cap` | AC-6 on browser login (`oort login`): `approve` refuses capped scope (400 `dev_scope_capped`) and code exchange refuses if cap narrowed in flight (`invalid_grant` + burned) | OAuth consent or redeem ignores the stored scope cap |
//! | `policy_and_scope_cap_changes_write_exact_audit_rows_without_secrets` | AC-8: each switch/cap change writes one audit row (actor, before, after), no-op writes 0, no secrets/message bodies appear | audit emission drops or leaks secrets |
//! | `widening_scope_cap_to_all_scopes_keeps_explicit_allow_list_in_db` | D16: switch-only update keeps `allowed_scopes = NULL`; narrowing then widening to all current scopes (or saving all current scopes directly) stores an explicit `text[]` allow-list instead of collapsing to `NULL`, while keeping GET/PATCH wire responses unchanged | full scope list collapses back to `NULL` or `None -> Some(all)` is treated as a no-op |
//! | `workspace_dev_access_policy_enforces_rls_force_check_constraints_and_momo_app_grants` | AC-10: FORCE RLS, cross-tenant isolation, empty `app.workspace_id` returns 0 rows, CHECKs reject invalid policy/scopes, `momo_app` has no DELETE | RLS/FORCE/CHECK/lockdown is weakened |

#[path = "common/apps_pg.rs"]
mod apps_pg;

use std::collections::BTreeSet;
use std::sync::OnceLock;

use apps_pg::{
    ensure_schema_and_roles, momo_app_pool, seed_channel, seed_hosted_agent, seed_workspace,
    start_server, superuser_pool, ServerOptions,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use momo_auth::{
    issue_dev_login_with_policy_in_tx, list_dev_credentials_in_tx,
    load_workspace_dev_access_policy_in_tx, preview_workspace_dev_access_policy_in_tx,
    DevAccessPolicy, DevListScope, DevTool, NewDevLogin, WorkspaceDevAccessPolicy, DEV_SCOPES,
    SCOPE_DEV_CHANNELS_READ, SCOPE_DEV_DMS_OPEN, SCOPE_DEV_IDENTITY, SCOPE_DEV_INBOX_READ,
    SCOPE_DEV_MEMBERS_READ, SCOPE_DEV_MESSAGES_READ, SCOPE_DEV_MESSAGES_WRITE,
    SCOPE_DEV_REACTIONS_WRITE, SCOPE_DEV_READ_STATE_WRITE, SCOPE_DEV_SEARCH,
};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::AgentPortOauthConfig;
use reqwest::{Client, Method};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const PASSWORD: &str = "dalmuri-policy-fixture-pw-1";
const ISSUER: &str = "https://oort.policy-conformance.test";
const DEV_CONSENT_URL: &str = "https://app.oort.policy-conformance.test/oauth/cli";
const DEV_RESOURCE: &str = "https://oort.policy-conformance.test/v1/mcp/me";
const CLIENT_ID: &str = "oort-cli";
const REDIRECT_URI: &str = "http://127.0.0.1:24681/callback";
const MCP_LEGACY_VERSION: &str = "2025-11-25";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

struct World {
    su: PgPool,
    app: PgPool,
    base: String,
    http: Client,
    ws: Uuid,
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    jwt: String,
}

#[derive(Clone)]
struct Card {
    id: Uuid,
    secret: String,
}

struct Reply {
    status: u16,
    headers: reqwest::header::HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    fn error_code(&self) -> Option<String> {
        self.json()["error"]["code"].as_str().map(str::to_owned)
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

fn expect_status(reply: &Reply, status: u16, what: &str) {
    assert_eq!(
        reply.status,
        status,
        "{what}: expected {status}, got {} {}",
        reply.status,
        reply.text()
    );
}

fn expect_code(reply: &Reply, status: u16, code: &str, what: &str) {
    expect_status(reply, status, what);
    assert_eq!(
        reply.error_code().as_deref(),
        Some(code),
        "{what}: expected error.code `{code}`, got {}",
        reply.text()
    );
}

fn dev_path(ws: Uuid, tail: &str) -> String {
    format!("/v1/workspaces/{ws}/dev-access{tail}")
}

fn read_only_scopes() -> Vec<&'static str> {
    vec![
        SCOPE_DEV_IDENTITY,
        SCOPE_DEV_CHANNELS_READ,
        SCOPE_DEV_MESSAGES_READ,
        SCOPE_DEV_INBOX_READ,
    ]
}

fn all_scopes() -> Vec<&'static str> {
    DEV_SCOPES.to_vec()
}

fn pct(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let (_, query) = url.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(v.to_string());
            }
        }
    }
    None
}

impl World {
    async fn boot() -> World {
        Self::boot_with(ServerOptions::default()).await
    }

    async fn boot_with_dev_oauth() -> World {
        Self::boot_with(ServerOptions::default().with_oauth(
            AgentPortOauthConfig::for_tests_dev_login(ISSUER, DEV_CONSENT_URL),
        ))
        .await
    }

    async fn boot_with(options: ServerOptions) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let ws = seed_workspace(&su).await;
        let base = start_server(app.clone(), options).await;
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");
        World {
            su,
            app,
            base,
            http,
            ws,
        }
    }

    async fn person_in(&self, ws: Uuid, role: &str, display_name: &str) -> Person {
        let id = Uuid::new_v4();
        let email = format!("{id}@policy-conformance.test");
        let handle = format!("u{}", &id.simple().to_string()[..10]);
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(display_name)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("seed human member");
        sqlx::query(
            "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
             VALUES ($1, $2, $3, true, momo_password_hash($4))",
        )
        .bind(id)
        .bind(ws)
        .bind(&email)
        .bind(PASSWORD)
        .execute(&self.su)
        .await
        .expect("seed human auth");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("seed workspace_membership");

        // Log in through the real password-login route so the full app session carries a live
        // session lineage (required by push-fetch-token and push-action-token minting).
        let login = self
            .send(
                Method::POST,
                "/v1/auth/login",
                None,
                Some(json!({
                    "email": email,
                    "password": PASSWORD,
                    "workspace": ws.to_string(),
                })),
            )
            .await;
        expect_status(&login, 200, "login seeded person");
        let jwt = login.json()["accessToken"]
            .as_str()
            .expect("login accessToken")
            .to_string();
        Person { id, jwt }
    }

    async fn person(&self, role: &str, handle: &str) -> Person {
        self.person_in(self.ws, role, handle).await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        bearer: Option<&str>,
        body: Option<Value>,
    ) -> Reply {
        let mut req = self.http.request(method, format!("{}{path}", self.base));
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        if let Some(json_body) = body {
            req = req.json(&json_body);
        }
        let resp = req.send().await.expect("http request");
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let bytes = resp.bytes().await.expect("read body").to_vec();
        Reply {
            status,
            headers,
            body: bytes,
        }
    }

    async fn send_form(&self, path: &str, form: &[(&str, &str)]) -> Reply {
        let resp = self
            .http
            .post(format!("{}{path}", self.base))
            .form(form)
            .send()
            .await
            .expect("form request");
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let bytes = resp.bytes().await.expect("read form body").to_vec();
        Reply {
            status,
            headers,
            body: bytes,
        }
    }

    async fn get_policy(&self, who: &Person) -> Reply {
        self.send(Method::GET, &dev_path(self.ws, ""), Some(&who.jwt), None)
            .await
    }

    /// Store `admins` for this workspace directly (no route, no audit row): the tests written
    /// around a switch that starts at `admins` keep that premise now that nothing stored reads
    /// `members` (ADR-0216 증보 D13).
    async fn start_at_admins(&self) {
        sqlx::query(
            "INSERT INTO workspace_dev_access_policy (workspace_id, policy) VALUES ($1, 'admins') \
             ON CONFLICT (workspace_id) DO UPDATE SET policy = EXCLUDED.policy",
        )
        .bind(self.ws)
        .execute(&self.su)
        .await
        .expect("store admins");
    }

    async fn patch_policy(&self, bearer: &str, body: Value) -> Reply {
        self.send(
            Method::PATCH,
            &dev_path(self.ws, ""),
            Some(bearer),
            Some(body),
        )
        .await
    }

    async fn preview_policy(&self, bearer: &str, body: Value) -> Reply {
        self.send(
            Method::POST,
            &dev_path(self.ws, "/preview"),
            Some(bearer),
            Some(body),
        )
        .await
    }

    async fn issue_card(&self, who: &Person, name: &str, scopes: &[&str]) -> Reply {
        self.send(
            Method::POST,
            &dev_path(self.ws, "/credentials"),
            Some(&who.jwt),
            Some(json!({
                "name": name,
                "tool": "cli",
                "scopes": scopes,
                "currentPassword": PASSWORD,
            })),
        )
        .await
    }

    async fn must_issue_card(&self, who: &Person, name: &str, scopes: &[&str]) -> Card {
        let reply = self.issue_card(who, name, scopes).await;
        expect_status(&reply, 201, &format!("issue card {name}"));
        let body = reply.json();
        Card {
            id: Uuid::parse_str(body["id"].as_str().expect("card id")).expect("uuid"),
            secret: body["token"].as_str().expect("card token").to_string(),
        }
    }

    async fn whoami(&self, secret: &str) -> Reply {
        self.send(Method::GET, &dev_path(self.ws, "/self"), Some(secret), None)
            .await
    }

    async fn revoke_self(&self, secret: &str) -> Reply {
        self.send(
            Method::DELETE,
            &dev_path(self.ws, "/self"),
            Some(secret),
            None,
        )
        .await
    }

    async fn mcp_rpc(&self, secret: &str, method: &str, params: Value) -> Reply {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params,
        });
        let mut req = self
            .http
            .post(format!("{}/v1/mcp/me", self.base))
            .bearer_auth(secret)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_LEGACY_VERSION)
            .header("mcp-method", method)
            .json(&body);
        if method == "tools/call" {
            req = req.header("mcp-name", params["name"].as_str().expect("tool name"));
        }
        let resp = req.send().await.expect("mcp request");
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let bytes = resp.bytes().await.expect("read mcp body").to_vec();
        Reply {
            status,
            headers,
            body: bytes,
        }
    }

    async fn mint_push_token(&self, who: &Person, route: &str) -> String {
        let reply = self
            .send(
                Method::POST,
                &format!("/v1/auth/{route}"),
                Some(&who.jwt),
                None,
            )
            .await;
        expect_status(&reply, 200, &format!("mint {route}"));
        reply.json()["token"]
            .as_str()
            .expect("push token")
            .to_string()
    }

    async fn message_count(&self, channel: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(self.ws)
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("count messages")
    }

    async fn is_token_revoked(&self, token_id: Uuid) -> bool {
        sqlx::query_scalar(
            "SELECT revoked_at IS NOT NULL FROM token WHERE workspace_id = $1 AND id = $2",
        )
        .bind(self.ws)
        .bind(token_id)
        .fetch_one(&self.su)
        .await
        .expect("read token revoked_at")
    }
}

fn mcp_tool_names(reply: &Reply) -> BTreeSet<String> {
    expect_status(reply, 200, "mcp tools/list");
    reply.json()["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name").to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// 1. AC-1, AC-2, AC-9, AC-11 (switch revert), AC-12 — default + dynamic switch
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn untouched_workspace_defaults_to_members_uncapped_and_switch_applies_on_next_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id, member.id]).await;

    // Untouched workspace: zero rows in workspace_dev_access_policy -> default `members` + all scopes
    // + guests allowed (ADR-0216 증보 D13 · D16 · O6).
    let policy_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count policy rows");
    assert_eq!(
        policy_rows, 0,
        "untouched workspace has no stored policy row"
    );

    for (who, role, can_manage_all) in [
        (&owner, "owner", true),
        (&admin, "admin", true),
        (&member, "member", false),
        (&guest, "guest", false),
    ] {
        let reply = w.get_policy(who).await;
        expect_status(&reply, 200, &format!("GET /dev-access as {role}"));
        assert_eq!(
            reply.json(),
            json!({
                "policy": "members",
                "allowedScopes": all_scopes(),
                "guestsAllowed": true,
                "canCreate": true,
                "canManageAll": can_manage_all,
            }),
            "default policy view for {role}"
        );
    }

    // Switch `members -> admins` (narrowing): from the very next request a member cannot issue
    // and cannot list others' credentials.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "admins"}))
            .await,
        200,
        "PATCH policy -> admins",
    );
    expect_code(
        &w.issue_card(&member, "민수-실패", &read_only_scopes())
            .await,
        403,
        "dev_access_denied",
        "member cannot issue under admins",
    );
    let list_all_denied = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&member.jwt),
            None,
        )
        .await;
    expect_status(&list_all_denied, 403, "member cannot list scope=all");

    // Switch `admins -> members`: takes effect on the very next request (goes RED if reverted to FIXED_POLICY!).
    let widen = w
        .patch_policy(&owner.jwt, json!({"policy": "members"}))
        .await;
    expect_status(&widen, 200, "PATCH policy -> members");
    assert_eq!(
        widen.json(),
        json!({
            "policy": "members",
            "allowedScopes": all_scopes(),
            "guestsAllowed": true,
            "revokedTokens": 0,
        })
    );

    let member_view = w.get_policy(&member).await;
    expect_status(&member_view, 200, "member GET /dev-access under members");
    assert_eq!(
        member_view.json(),
        json!({
            "policy": "members",
            "allowedScopes": all_scopes(),
            "guestsAllowed": true,
            "canCreate": true,
            "canManageAll": false,
        })
    );

    // Non-admin still cannot see other people's credentials (AC-9).
    let _owner_card = w
        .must_issue_card(&owner, "도현-카드", &read_only_scopes())
        .await;
    let member_list_all = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&member.jwt),
            None,
        )
        .await;
    expect_status(
        &member_list_all,
        403,
        "member still refused scope=all under members",
    );

    // Member can create and immediately use a card on the next request.
    let member_card = w
        .must_issue_card(&member, "민수-노트북", &read_only_scopes())
        .await;
    expect_status(
        &w.whoami(&member_card.secret).await,
        200,
        "member whoami under members",
    );
    let channels_ok = w
        .send(
            Method::GET,
            &format!("/v1/workspaces/{}/channels", w.ws),
            Some(&member_card.secret),
            None,
        )
        .await;
    expect_status(&channels_ok, 200, "member card reads channels");
    assert!(
        channels_ok.json()["channels"]
            .as_array()
            .expect("channel list")
            .iter()
            .any(|item| item["id"].as_str() == Some(&ch.to_string())),
        "member card sees joined channel"
    );

    // A guest is admitted under `members` with 「읽기」 only (증보 D29), and not once
    // 「게스트의 연결 허용」 is off.
    assert_eq!(w.get_policy(&guest).await.json()["canCreate"], json!(true));
    expect_code(
        &w.issue_card(&guest, "유진-쓰기", &all_scopes()).await,
        400,
        "dev_scope_denied",
        "guest asking for more than read",
    );
    for scopes in [
        &["dev:work:read"][..],
        &["dev:work:read", "dev:work:write"][..],
        &["dev:work:read", "dev:work:report"][..],
    ] {
        expect_code(
            &w.issue_card(&guest, "work", scopes).await,
            400,
            "dev_scope_denied",
            "guest work scopes",
        );
    }
    let _guest_card = w
        .must_issue_card(&guest, "유진-읽기", &read_only_scopes())
        .await;
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"guestsAllowed": false}))
            .await,
        200,
        "PATCH guestsAllowed -> false",
    );
    assert_eq!(w.get_policy(&guest).await.json()["canCreate"], json!(false));
    expect_code(
        &w.issue_card(&guest, "유진-불가", &read_only_scopes()).await,
        403,
        "dev_access_denied",
        "guest refused while guests are not allowed",
    );

    // Switch `members -> off`: takes effect on the very next request for everyone including owner.
    let disable = w.patch_policy(&admin.jwt, json!({"policy": "off"})).await;
    expect_status(&disable, 200, "PATCH policy -> off");
    assert_eq!(disable.json()["policy"], json!("off"));
    assert_eq!(w.get_policy(&owner).await.json()["canCreate"], json!(false));
    assert_eq!(
        w.get_policy(&owner).await.json()["canManageAll"],
        json!(true)
    );
    expect_code(
        &w.issue_card(&owner, "도현-끔-거절", &read_only_scopes())
            .await,
        403,
        "dev_access_denied",
        "owner refused issuing when switch is off",
    );

    // Switch `off -> admins`: owner can issue again on the next request.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "admins"}))
            .await,
        200,
        "PATCH policy -> admins",
    );
    let _owner_card_2 = w
        .must_issue_card(&owner, "도현-재발급", &read_only_scopes())
        .await;
}

// ---------------------------------------------------------------------------
// 2. AC-3 — credential matrix & general settings isolation
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn only_owner_or_admin_full_app_session_can_update_policy() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    // This test's premise: the switch starts at `admins` (증보 D13 made `members` the default).
    w.start_at_admins().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;
    let other_ws = seed_workspace(&w.su).await;
    let other_owner = w.person_in(other_ws, "owner", "강민호").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id]).await;

    let agent = seed_hosted_agent(&w.su, w.ws, owner.id, "bot", &[ch], true, false).await;
    let agent_bearer = agent.bearer.as_deref().expect("hosted agent bearer");
    let owner_card = w.must_issue_card(&owner, "도현-카드", &all_scopes()).await;
    let push_fetch = w.mint_push_token(&owner, "push-fetch-token").await;
    let push_action = w.mint_push_token(&owner, "push-action-token").await;

    // Unauthenticated -> 401.
    let unauth = w
        .send(
            Method::PATCH,
            &dev_path(w.ws, ""),
            None,
            Some(json!({"policy": "members"})),
        )
        .await;
    expect_status(&unauth, 401, "unauthenticated PATCH /dev-access");

    // Non-admin human sessions (member, guest) and foreign workspace owner -> 403.
    for (label, token) in [
        ("member", member.jwt.as_str()),
        ("guest", guest.jwt.as_str()),
        ("foreign_owner", other_owner.jwt.as_str()),
    ] {
        let reply = w.patch_policy(token, json!({"policy": "members"})).await;
        expect_status(&reply, 403, &format!("{label} cannot PATCH /dev-access"));
    }

    // Developer token -> 403 `dev_route_not_allowed`.
    expect_code(
        &w.patch_policy(&owner_card.secret, json!({"policy": "members"}))
            .await,
        403,
        "dev_route_not_allowed",
        "developer token cannot PATCH /dev-access",
    );

    // Agent bearer -> 403.
    expect_status(
        &w.patch_policy(agent_bearer, json!({"policy": "members"}))
            .await,
        403,
        "agent bearer cannot PATCH /dev-access",
    );

    // Narrow push tokens (`push_fetch`, `push_action`) -> 403 (or 401 from narrow door, never 2xx).
    for (label, token) in [("push_fetch", &push_fetch), ("push_action", &push_action)] {
        let reply = w.patch_policy(token, json!({"policy": "members"})).await;
        assert!(
            reply.status == 401 || reply.status == 403,
            "{label} must be refused (401/403), got {} {}",
            reply.status,
            reply.text()
        );
    }

    // General workspace settings PATCH must refuse any dev-access keys.
    for body in [
        json!({"dev_access_policy": "members"}),
        json!({"devAccessPolicy": "members"}),
        json!({"allowed_scopes": [SCOPE_DEV_IDENTITY]}),
        json!({"allowedScopes": [SCOPE_DEV_IDENTITY]}),
        json!({"policy": "members"}),
    ] {
        let reply = w
            .send(
                Method::PATCH,
                &format!("/v1/workspaces/{}/settings", w.ws),
                Some(&owner.jwt),
                Some(body.clone()),
            )
            .await;
        expect_status(&reply, 400, &format!("PATCH /settings refuses {body}"));
    }

    // Confirm none of the refusals mutated the stored policy.
    assert_eq!(w.get_policy(&owner).await.json()["policy"], json!("admins"));

    // Positive controls: owner and admin full person app sessions succeed.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "owner full session PATCH -> members",
    );
    assert_eq!(
        w.get_policy(&owner).await.json()["policy"],
        json!("members")
    );

    expect_status(
        &w.patch_policy(&admin.jwt, json!({"policy": "admins"}))
            .await,
        200,
        "admin full session PATCH -> admins",
    );
    assert_eq!(w.get_policy(&owner).await.json()["policy"], json!("admins"));
}

// ---------------------------------------------------------------------------
// 3. AC-4 & AC-11 — atomic revocation on narrow/off and non-revival
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn narrowing_or_disabling_switch_atomically_revokes_affected_tokens_and_never_revives_them() {
    let _guard = test_lock().await;
    let w = World::boot_with_dev_oauth().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;

    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "widen to members",
    );

    // Owner, admin, and member each hold live cards.
    let owner_card = w
        .must_issue_card(&owner, "도현-카드", &read_only_scopes())
        .await;
    let admin_card = w
        .must_issue_card(&admin, "서연-카드", &read_only_scopes())
        .await;
    let member_card = w
        .must_issue_card(&member, "민수-카드", &read_only_scopes())
        .await;

    // Member also holds a browser-login lineage (access + refresh tokens).
    let ws_id = w.ws;
    let member_id = member.id;
    let member_login = with_tenant_tx(&w.app, ws_id, move |conn| {
        Box::pin(async move {
            let new_login = NewDevLogin {
                label: "민수-맥북".to_string(),
                tool: DevTool::Cli,
                client: CLIENT_ID.to_string(),
                device_name: Some("민수-맥북".to_string()),
                scopes: read_only_scopes().into_iter().map(str::to_string).collect(),
                channel_ids: None,
            };
            Ok::<_, DbError>(
                issue_dev_login_with_policy_in_tx(
                    conn,
                    ws_id,
                    member_id,
                    &new_login,
                    &WorkspaceDevAccessPolicy::uncapped(DevAccessPolicy::Members),
                )
                .await?,
            )
        })
    })
    .await
    .expect("issue login tx")
    .expect("member login issued");

    // Member also has an approved-but-unexchanged browser-login authorization code.
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let authz_query = format!(
        "response_type=code&client_id={}&redirect_uri={}&scope={}&resource={}&state=s1&code_challenge={}&code_challenge_method=S256",
        pct(CLIENT_ID),
        pct(REDIRECT_URI),
        pct("dev:identity dev:channels:read"),
        pct(DEV_RESOURCE),
        pct(&challenge),
    );
    let authz = w
        .send(
            Method::GET,
            &format!("/v1/oauth/authorize?{authz_query}"),
            None,
            None,
        )
        .await;
    expect_status(&authz, 302, "authorize redirect");
    let location = authz.header("location").expect("Location header");
    let signed_req = query_param(location, "request").expect("signed request param");
    let approve = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/authorization-requests/approve"),
            Some(&member.jwt),
            Some(json!({
                "request": signed_req,
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&approve, 200, "member approves pending login");
    let redirect_to = approve.json()["redirectTo"]
        .as_str()
        .expect("redirectTo")
        .to_string();
    let pending_code = query_param(&redirect_to, "code").expect("auth code");

    // Control: all live tokens work before narrowing.
    expect_status(&w.whoami(&owner_card.secret).await, 200, "owner card live");
    expect_status(&w.whoami(&admin_card.secret).await, 200, "admin card live");
    expect_status(
        &w.whoami(&member_card.secret).await,
        200,
        "member card live",
    );
    expect_status(
        &w.whoami(&member_login.access).await,
        200,
        "member login access live",
    );

    // Narrow `members -> admins`: member's card, login access+refresh, AND pending code are revoked
    // atomically in the same transaction; owner & admin cards stay alive!
    // (Goes RED if narrowing revocation is removed!)
    let narrow = w
        .patch_policy(&owner.jwt, json!({"policy": "admins"}))
        .await;
    expect_status(&narrow, 200, "narrow members -> admins");
    assert_eq!(
        narrow.json()["revokedTokens"].as_i64(),
        Some(3),
        "member card + access + refresh = 3 tokens revoked: {}",
        narrow.text()
    );

    assert!(
        w.is_token_revoked(member_card.id).await,
        "member card revoked in DB"
    );
    assert!(
        w.is_token_revoked(member_login.access_token_id).await,
        "member login access revoked in DB"
    );
    assert!(
        w.is_token_revoked(member_login.refresh_token_id).await,
        "member login refresh revoked in DB"
    );
    assert!(
        !w.is_token_revoked(owner_card.id).await,
        "owner card stays live"
    );
    assert!(
        !w.is_token_revoked(admin_card.id).await,
        "admin card stays live"
    );

    let pending_status: String = sqlx::query_scalar(
        "SELECT status FROM dev_login_authorization WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(member.id)
    .fetch_one(&w.su)
    .await
    .expect("read pending login status");
    assert_eq!(
        pending_status, "revoked",
        "pending browser login burned on narrow"
    );

    // Owner and admin cards still work; member's old credentials & pending code all fail.
    expect_status(
        &w.whoami(&owner_card.secret).await,
        200,
        "owner card still live",
    );
    expect_status(
        &w.whoami(&admin_card.secret).await,
        200,
        "admin card still live",
    );
    expect_status(
        &w.whoami(&member_card.secret).await,
        401,
        "member card revoked",
    );
    expect_status(
        &w.whoami(&member_login.access).await,
        401,
        "member login access revoked",
    );
    let refresh_fail = w
        .send_form(
            "/v1/oauth/token",
            &[
                ("grant_type", "refresh_token"),
                ("client_id", CLIENT_ID),
                ("refresh_token", &member_login.refresh),
            ],
        )
        .await;
    expect_status(&refresh_fail, 400, "revoked refresh refused");
    assert_eq!(refresh_fail.json()["error"], json!("invalid_grant"));

    let code_fail = w
        .send_form(
            "/v1/oauth/token",
            &[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", &pending_code),
                ("redirect_uri", REDIRECT_URI),
                ("code_verifier", &verifier),
            ],
        )
        .await;
    expect_status(&code_fail, 400, "burned pending code refused");
    assert_eq!(code_fail.json()["error"], json!("invalid_grant"));

    // Re-widen `admins -> members`: revoked tokens NEVER revive!
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "re-widen admins -> members",
    );
    expect_status(
        &w.whoami(&member_card.secret).await,
        401,
        "old member card must NOT revive after re-widen",
    );
    expect_status(
        &w.whoami(&member_login.access).await,
        401,
        "old member login access must NOT revive after re-widen",
    );
    let refresh_still_dead = w
        .send_form(
            "/v1/oauth/token",
            &[
                ("grant_type", "refresh_token"),
                ("client_id", CLIENT_ID),
                ("refresh_token", &member_login.refresh),
            ],
        )
        .await;
    expect_status(
        &refresh_still_dead,
        400,
        "old refresh still dead after re-widen",
    );

    // Positive control: member can issue a brand-new card after re-widen.
    let member_fresh = w
        .must_issue_card(&member, "민수-새카드", &read_only_scopes())
        .await;
    expect_status(
        &w.whoami(&member_fresh.secret).await,
        200,
        "fresh member card works",
    );

    // Disable completely (`members -> off`): owner, admin, and member cards ALL revoked permanently.
    let off = w.patch_policy(&owner.jwt, json!({"policy": "off"})).await;
    expect_status(&off, 200, "disable switch -> off");
    assert_eq!(off.json()["revokedTokens"].as_i64(), Some(3));
    assert!(w.is_token_revoked(owner_card.id).await);
    assert!(w.is_token_revoked(admin_card.id).await);
    assert!(w.is_token_revoked(member_fresh.id).await);

    // Re-widen `off -> admins`: owner's and admin's old cards stay dead (401), fresh card works.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "admins"}))
            .await,
        200,
        "re-widen off -> admins",
    );
    expect_status(
        &w.whoami(&owner_card.secret).await,
        401,
        "old owner card stays dead",
    );
    expect_status(
        &w.whoami(&admin_card.secret).await,
        401,
        "old admin card stays dead",
    );
    let owner_fresh = w
        .must_issue_card(&owner, "도현-새카드", &read_only_scopes())
        .await;
    expect_status(
        &w.whoami(&owner_fresh.secret).await,
        200,
        "fresh owner card works",
    );
}

// ---------------------------------------------------------------------------
// 4. AC-5, AC-6, AC-7, AC-11 — scope cap create/REST/MCP/whoami + re-widen
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn scope_cap_enforced_on_create_rest_human_mcp_whoami_and_restores_on_widen() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    // This test's premise: the switch starts at `admins` (증보 D13 made `members` the default).
    w.start_at_admins().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id, admin.id]).await;

    // `dev:identity` (required for whoami / self-logout) cannot be removed from the cap,
    // and explicit `null` is refused fail-closed -> 400.
    for bad_cap in [
        json!({"allowedScopes": null}),
        json!({"allowedScopes": []}),
        json!({"allowedScopes": [SCOPE_DEV_CHANNELS_READ, SCOPE_DEV_MESSAGES_READ]}),
        json!({"allowedScopes": [SCOPE_DEV_IDENTITY, "dev:work:reopen"]}),
    ] {
        expect_status(
            &w.patch_policy(&owner.jwt, bad_cap.clone()).await,
            400,
            &format!("bad allowedScopes refused: {bad_cap}"),
        );
    }

    // Owner creates a full-scope card (all 5 scopes) before any cap is set.
    let full_card = w
        .must_issue_card(&owner, "도현-풀카드", &all_scopes())
        .await;

    // Control before cap: REST write works, MCP lists all 5 tools, whoami reports cappedScopes: [].
    let before_send = w
        .send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{ch}/messages", w.ws),
            Some(&full_card.secret),
            Some(json!({"body": "상한 전 메시지", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    expect_status(&before_send, 201, "REST write works before cap");
    assert_eq!(w.message_count(ch).await, 1);

    let before_tools = mcp_tool_names(&w.mcp_rpc(&full_card.secret, "tools/list", json!({})).await);
    assert!(
        before_tools.contains("oort_me_post"),
        "oort_me_post listed before cap"
    );

    let before_whoami = w.whoami(&full_card.secret).await;
    expect_status(&before_whoami, 200, "whoami before cap");
    assert_eq!(before_whoami.json()["scopes"], json!(all_scopes()));
    assert_eq!(before_whoami.json()["cappedScopes"], json!([]));

    // Admin sets scope cap to read-only (drops `dev:messages:write`).
    let set_cap = w
        .patch_policy(&admin.jwt, json!({"allowedScopes": read_only_scopes()}))
        .await;
    expect_status(&set_cap, 200, "PATCH allowedScopes -> read-only");
    assert_eq!(
        set_cap.json(),
        json!({
            "policy": "admins",
            "allowedScopes": read_only_scopes(),
            "guestsAllowed": true,
            "revokedTokens": 0,
        })
    );

    // (a) Creating a NEW card asking for the capped scope -> 400 `dev_scope_capped` (0 rows added).
    expect_code(
        &w.issue_card(&owner, "도현-쓰기요청", &all_scopes()).await,
        400,
        "dev_scope_capped",
        "create with capped scope refused 400 dev_scope_capped",
    );
    // Positive control: creating a card within the cap succeeds (201).
    let read_card = w
        .must_issue_card(&owner, "도현-읽기카드", &read_only_scopes())
        .await;

    // (b) Existing full-scope card is NOT revoked, but `dev:messages:write` is refused on the very
    // next request (403 `dev_scope_capped`) — goes RED if use-time scope-cap check is removed!
    assert!(
        !w.is_token_revoked(full_card.id).await,
        "existing card must NOT be revoked by cap"
    );

    let capped_rest_send = w
        .send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{ch}/messages", w.ws),
            Some(&full_card.secret),
            Some(json!({"body": "막혀야 하는 글", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    expect_code(
        &capped_rest_send,
        403,
        "dev_scope_capped",
        "REST write blocked 403 dev_scope_capped on next request",
    );
    assert_eq!(
        w.message_count(ch).await,
        1,
        "blocked REST write stored nothing"
    );

    // Verify audit recorded `auth.dev_token.scope_denied` with `reason = "scope_capped"`.
    let cap_deny_reason: Option<String> = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'auth.dev_token.scope_denied' \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(w.ws)
    .fetch_optional(&w.su)
    .await
    .expect("read scope_denied audit");
    assert_eq!(cap_deny_reason.as_deref(), Some("scope_capped"));

    // Uncapped scope on the SAME card still works!
    let still_reads = w
        .send(
            Method::GET,
            &format!("/v1/workspaces/{}/channels", w.ws),
            Some(&full_card.secret),
            None,
        )
        .await;
    expect_status(&still_reads, 200, "uncapped GET /channels still works");

    // (c) Human MCP: `oort_me_post` disappears from `tools/list` AND cannot be called!
    let capped_tools = mcp_tool_names(&w.mcp_rpc(&full_card.secret, "tools/list", json!({})).await);
    assert!(
        !capped_tools.contains("oort_me_post"),
        "oort_me_post must vanish from MCP tools/list when dev:messages:write is capped: {capped_tools:?}"
    );
    for kept in [
        "oort_me_whoami",
        "oort_me_channels",
        "oort_me_read",
        "oort_me_inbox",
    ] {
        assert!(capped_tools.contains(kept), "{kept} remains listed");
    }

    let capped_mcp_call = w
        .mcp_rpc(
            &full_card.secret,
            "tools/call",
            json!({
                "name": "oort_me_post",
                "arguments": {
                    "channelId": ch,
                    "body": "MCP로 막혀야 하는 글",
                    "clientMsgId": Uuid::new_v4(),
                }
            }),
        )
        .await;
    expect_status(
        &capped_mcp_call,
        400,
        "calling capped MCP tool answers HTTP 400 unknown tool",
    );
    assert_eq!(
        capped_mcp_call.json()["error"]["code"],
        json!(-32602),
        "calling capped MCP tool fails as unknown tool: {}",
        capped_mcp_call.text()
    );
    assert_eq!(
        w.message_count(ch).await,
        1,
        "blocked MCP post stored nothing"
    );

    // (d) AC-7: both REST `GET /dev-access/self` AND MCP `oort_me_whoami` report granted `scopes`
    // and blocked `cappedScopes` separately!
    let capped_whoami = w.whoami(&full_card.secret).await;
    expect_status(&capped_whoami, 200, "REST whoami under cap");
    assert_eq!(capped_whoami.json()["scopes"], json!(all_scopes()));
    // Every scope outside the read-only cap is reported blocked (the 증보 D15 ones included).
    assert_eq!(
        capped_whoami.json()["cappedScopes"],
        json!([
            SCOPE_DEV_MESSAGES_WRITE,
            "dev:search",
            "dev:reactions:write",
            "dev:dms:open",
            "dev:read-state:write",
            "dev:members:read",
            "dev:work:read",
            "dev:work:write",
            "dev:work:report"
        ])
    );

    let mcp_whoami_reply = w
        .mcp_rpc(
            &full_card.secret,
            "tools/call",
            json!({"name": "oort_me_whoami", "arguments": {}}),
        )
        .await;
    expect_status(&mcp_whoami_reply, 200, "MCP oort_me_whoami under cap");
    let mcp_whoami = &mcp_whoami_reply.json()["result"]["structuredContent"];
    assert_eq!(mcp_whoami["scopes"], json!(all_scopes()));
    assert_eq!(
        mcp_whoami["cappedScopes"],
        capped_whoami.json()["cappedScopes"]
    );

    // Self-logout (`DELETE /dev-access/self`) keeps working under any cap because `dev:identity` is preserved.
    expect_status(
        &w.revoke_self(&read_card.secret).await,
        200,
        "self-logout still works under cap",
    );

    // (e) Re-widen cap (pass full DEV_SCOPES -> stored as explicit allow-list, not NULL; all current scopes allowed): next request works again!
    let clear_cap = w
        .patch_policy(&owner.jwt, json!({"allowedScopes": all_scopes()}))
        .await;
    expect_status(&clear_cap, 200, "clear cap via full allowedScopes");
    assert_eq!(clear_cap.json()["allowedScopes"], json!(all_scopes()));

    let restored_rest_send = w
        .send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{ch}/messages", w.ws),
            Some(&full_card.secret),
            Some(json!({"body": "상한 해제 후 REST 메시지", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    expect_status(
        &restored_rest_send,
        201,
        "REST write works again after widening cap",
    );
    assert_eq!(w.message_count(ch).await, 2);

    let restored_tools =
        mcp_tool_names(&w.mcp_rpc(&full_card.secret, "tools/list", json!({})).await);
    assert!(
        restored_tools.contains("oort_me_post"),
        "oort_me_post returns after widen"
    );

    let restored_mcp_post = w
        .mcp_rpc(
            &full_card.secret,
            "tools/call",
            json!({
                "name": "oort_me_post",
                "arguments": {
                    "channelId": ch,
                    "body": "상한 해제 후 MCP 메시지",
                    "clientMsgId": Uuid::new_v4(),
                }
            }),
        )
        .await;
    expect_status(&restored_mcp_post, 200, "MCP post works again after widen");
    assert_eq!(restored_mcp_post.json()["result"]["isError"], json!(false));
    assert_eq!(w.message_count(ch).await, 3);

    let restored_whoami = w.whoami(&full_card.secret).await;
    expect_status(&restored_whoami, 200, "whoami after widen");
    assert_eq!(restored_whoami.json()["cappedScopes"], json!([]));
}

// ---------------------------------------------------------------------------
// 5. AC-6 on browser login (`oort login`) consent + code exchange
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn browser_login_approve_and_code_exchange_enforce_scope_cap() {
    let _guard = test_lock().await;
    let w = World::boot_with_dev_oauth().await;
    let owner = w.person("owner", "이도현").await;

    let start_authz = |challenge: &str| {
        format!(
            "/v1/oauth/authorize?response_type=code&client_id={}&redirect_uri={}&scope={}&resource={}&state=s2&code_challenge={}&code_challenge_method=S256",
            pct(CLIENT_ID),
            pct(REDIRECT_URI),
            pct("dev:identity dev:channels:read dev:messages:read dev:messages:write dev:inbox:read"),
            pct(DEV_RESOURCE),
            pct(challenge),
        )
    };

    // The write scope needs every read scope (ADR-0216 증보 D15).
    let write_approved_scopes = vec![
        SCOPE_DEV_IDENTITY,
        SCOPE_DEV_CHANNELS_READ,
        SCOPE_DEV_MESSAGES_READ,
        SCOPE_DEV_MESSAGES_WRITE,
        SCOPE_DEV_INBOX_READ,
    ];

    // (1a) Narrow cap to read-only -> explicit approval requesting `dev:messages:write` returns
    // 400 `dev_scope_capped` and writes no authorization row.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": read_only_scopes()}))
            .await,
        200,
        "narrow cap to read-only",
    );
    let verifier1 = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge1 = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier1.as_bytes()));
    let authz1 = w
        .send(Method::GET, &start_authz(&challenge1), None, None)
        .await;
    expect_status(&authz1, 302, "authorize 1");
    let req1 = query_param(authz1.header("location").expect("loc1"), "request").expect("req1");
    let approve_capped = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/authorization-requests/approve"),
            Some(&owner.jwt),
            Some(json!({
                "request": req1,
                "approvedScopes": write_approved_scopes,
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_code(
        &approve_capped,
        400,
        "dev_scope_capped",
        "browser login approve with capped scope returns 400 dev_scope_capped",
    );

    // (1b) Narrow cap to identity-only -> omitting `approvedScopes` (defaults to read-only ∩
    // requested = [dev:identity, dev:channels:read]) ALSO returns 400 `dev_scope_capped`.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": [SCOPE_DEV_IDENTITY]}))
            .await,
        200,
        "narrow cap to identity-only",
    );
    let verifier1b = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge1b = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier1b.as_bytes()));
    let authz1b = w
        .send(Method::GET, &start_authz(&challenge1b), None, None)
        .await;
    expect_status(&authz1b, 302, "authorize 1b");
    let req1b = query_param(authz1b.header("location").expect("loc1b"), "request").expect("req1b");
    let approve_default_capped = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/authorization-requests/approve"),
            Some(&owner.jwt),
            Some(json!({
                "request": req1b,
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_code(
        &approve_default_capped,
        400,
        "dev_scope_capped",
        "browser login approve with default read-only scopes under identity-only cap returns 400 dev_scope_capped",
    );

    let authz_rows_after_refusals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM dev_login_authorization WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .expect("count authz rows");
    assert_eq!(
        authz_rows_after_refusals, 0,
        "capped approvals must store no authorization row"
    );

    // (2) Widen cap -> approve with `dev:messages:write` succeeds -> narrow cap BEFORE code
    // exchange -> exchange returns `invalid_grant`, code is burned, and zero dev tokens are minted.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": all_scopes()}))
            .await,
        200,
        "widen cap back",
    );
    let verifier2 = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge2 = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier2.as_bytes()));
    let authz2 = w
        .send(Method::GET, &start_authz(&challenge2), None, None)
        .await;
    expect_status(&authz2, 302, "authorize 2");
    let req2 = query_param(authz2.header("location").expect("loc2"), "request").expect("req2");
    let approve_ok = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/authorization-requests/approve"),
            Some(&owner.jwt),
            Some(json!({
                "request": req2,
                "approvedScopes": write_approved_scopes,
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&approve_ok, 200, "approve succeeds while uncapped");
    let code2 = query_param(
        approve_ok.json()["redirectTo"]
            .as_str()
            .expect("redirectTo"),
        "code",
    )
    .expect("code2");

    // Now narrow cap before exchange.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": read_only_scopes()}))
            .await,
        200,
        "narrow cap in flight",
    );
    let exchange_fail = w
        .send_form(
            "/v1/oauth/token",
            &[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", &code2),
                ("redirect_uri", REDIRECT_URI),
                ("code_verifier", &verifier2),
            ],
        )
        .await;
    expect_status(
        &exchange_fail,
        400,
        "exchange refused when scope capped in flight",
    );
    assert_eq!(exchange_fail.json()["error"], json!("invalid_grant"));

    let burned_status: String = sqlx::query_scalar(
        "SELECT status FROM dev_login_authorization WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("read burned code status");
    assert_eq!(
        burned_status, "revoked",
        "capped code exchange must burn the authorization code"
    );

    let minted_dev_tokens: i64 =
        sqlx::query_scalar("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev'")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .expect("count dev tokens");
    assert_eq!(
        minted_dev_tokens, 0,
        "no dev tokens minted on capped code exchange"
    );
}

// ---------------------------------------------------------------------------
// 6. AC-8 — audit rows on every switch & scope-cap change, zero secrets
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn policy_and_scope_cap_changes_write_exact_audit_rows_without_secrets() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    // This test's premise: the switch starts at `admins` (증보 D13 made `members` the default).
    w.start_at_admins().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;

    // (1) Switch-only change -> 1 `dev_token.policy_updated`.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "switch admins -> members",
    );
    // (2) Cap-only change -> 1 `dev_token.scope_cap_updated`.
    expect_status(
        &w.patch_policy(&admin.jwt, json!({"allowedScopes": read_only_scopes()}))
            .await,
        200,
        "cap all -> read-only",
    );
    // (3) Combined change -> 1 of each.
    expect_status(
        &w.patch_policy(
            &owner.jwt,
            json!({"policy": "admins", "allowedScopes": [SCOPE_DEV_IDENTITY]}),
        )
        .await,
        200,
        "combined switch + cap change",
    );
    // (4) No-op PATCH -> 0 new audit rows.
    expect_status(
        &w.patch_policy(
            &admin.jwt,
            json!({"policy": "admins", "allowedScopes": [SCOPE_DEV_IDENTITY]}),
        )
        .await,
        200,
        "no-op PATCH",
    );

    let rows = sqlx::query(
        "SELECT action, actor_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 \
            AND action IN ('dev_token.policy_updated', 'dev_token.scope_cap_updated') \
          ORDER BY id ASC",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .expect("read policy audit rows");
    assert_eq!(
        rows.len(),
        4,
        "expected 2 policy + 2 cap audit rows, 0 for no-op"
    );

    let action0: String = rows[0].get("action");
    let actor0: Uuid = rows[0].get("actor_member_id");
    let detail0: Value = rows[0].get("detail");
    assert_eq!(action0, "dev_token.policy_updated");
    assert_eq!(actor0, owner.id);
    assert_eq!(detail0["before"], json!("admins"));
    assert_eq!(detail0["after"], json!("members"));
    assert_eq!(detail0["revoked_tokens"], json!(0));
    assert_eq!(detail0["revoked_pending_logins"], json!(0));

    let action1: String = rows[1].get("action");
    let actor1: Uuid = rows[1].get("actor_member_id");
    let detail1: Value = rows[1].get("detail");
    assert_eq!(action1, "dev_token.scope_cap_updated");
    assert_eq!(actor1, admin.id);
    assert_eq!(detail1["before"], json!(all_scopes()));
    assert_eq!(detail1["after"], json!(read_only_scopes()));

    let action2: String = rows[2].get("action");
    let detail2: Value = rows[2].get("detail");
    assert_eq!(action2, "dev_token.policy_updated");
    assert_eq!(detail2["before"], json!("members"));
    assert_eq!(detail2["after"], json!("admins"));

    let action3: String = rows[3].get("action");
    let detail3: Value = rows[3].get("detail");
    assert_eq!(action3, "dev_token.scope_cap_updated");
    assert_eq!(detail3["before"], json!(read_only_scopes()));
    assert_eq!(detail3["after"], json!([SCOPE_DEV_IDENTITY]));

    // Ensure no secret or password ever lands in audit_log.
    let all_audit: Vec<String> =
        sqlx::query_scalar("SELECT detail::text FROM audit_log WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_all(&w.su)
            .await
            .expect("read all audit details");
    for text in all_audit {
        assert!(!text.contains(PASSWORD), "audit must not contain password");
        assert!(
            !text.contains("momo_dev_"),
            "audit must not contain dev token secret"
        );
    }
}

// ---------------------------------------------------------------------------
// 6b. D16 — explicit full allow-list stays stored as a list (never NULL)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn widening_scope_cap_to_all_scopes_keeps_explicit_allow_list_in_db() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    // This test's premise: the switch starts at `admins` (증보 D13 made `members` the default).
    w.start_at_admins().await;
    let owner = w.person("owner", "공간 소유자").await;

    let expected_all: Vec<String> = all_scopes().into_iter().map(str::to_string).collect();
    let expected_read_only: Vec<String> =
        read_only_scopes().into_iter().map(str::to_string).collect();

    // (1) Switch-only PATCH on a workspace whose scope cap was never touched leaves
    // `allowed_scopes` as SQL NULL while returning all current scopes on GET.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "switch-only PATCH keeps scope cap untouched",
    );
    let stored_untouched: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT allowed_scopes FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("read untouched allowed_scopes");
    assert_eq!(
        stored_untouched, None,
        "workspace that never configured a scope cap must keep allowed_scopes = NULL"
    );

    // (2) Narrow cap -> stored as explicit read-only list.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": read_only_scopes()}))
            .await,
        200,
        "narrow cap to read-only",
    );
    let stored_narrowed: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT allowed_scopes FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("read narrowed allowed_scopes");
    assert_eq!(stored_narrowed, Some(expected_read_only));

    // (3) Widen back to all current scopes -> stored column MUST stay Some(all_scopes),
    // NOT NULL, so scopes added in future releases remain closed by default.
    let widened = w
        .patch_policy(&owner.jwt, json!({"allowedScopes": all_scopes()}))
        .await;
    expect_status(&widened, 200, "widen cap back to all current scopes");
    assert_eq!(
        widened.json(),
        json!({
            "policy": "members",
            "allowedScopes": all_scopes(),
            "guestsAllowed": true,
            "revokedTokens": 0,
        })
    );

    let stored_widened: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT allowed_scopes FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("read widened allowed_scopes");
    assert_eq!(
        stored_widened,
        Some(expected_all.clone()),
        "widening back to all current scopes must persist the explicit allow-list instead of collapsing to NULL"
    );

    // Domain loader and GET response both read back the explicit list cleanly.
    let loaded = with_tenant_tx(&w.app, w.ws, move |conn| {
        let ws = w.ws;
        Box::pin(async move {
            load_workspace_dev_access_policy_in_tx(conn, ws)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .expect("load policy through momo_app");
    assert_eq!(loaded.allowed_scopes, Some(expected_all.clone()));
    assert_eq!(loaded.effective_allowed_scopes(), expected_all);

    let get_after_widen = w.get_policy(&owner).await;
    expect_status(&get_after_widen, 200, "GET /dev-access after widen");
    assert_eq!(
        get_after_widen.json(),
        json!({
            "policy": "members",
            "allowedScopes": all_scopes(),
            "guestsAllowed": true,
            "canCreate": true,
            "canManageAll": true,
        })
    );

    // (4) Directly saving all current scopes on an untouched workspace transitions
    // NULL -> Some(all_scopes) (persisted, not skipped as a no-op), and repeating it
    // writes zero additional audit rows.
    let ws_direct = seed_workspace(&w.su).await;
    let owner_direct = w.person_in(ws_direct, "owner", "둘째 소유자").await;
    let direct_patch = w
        .send(
            Method::PATCH,
            &dev_path(ws_direct, ""),
            Some(&owner_direct.jwt),
            Some(json!({"allowedScopes": all_scopes()})),
        )
        .await;
    expect_status(
        &direct_patch,
        200,
        "direct full allow-list PATCH on untouched workspace",
    );
    let stored_direct: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT allowed_scopes FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(ws_direct)
    .fetch_one(&w.su)
    .await
    .expect("read direct full allowed_scopes");
    assert_eq!(
        stored_direct,
        Some(expected_all),
        "saving all current scopes directly must persist the explicit allow-list instead of leaving NULL"
    );

    let repeat_patch = w
        .send(
            Method::PATCH,
            &dev_path(ws_direct, ""),
            Some(&owner_direct.jwt),
            Some(json!({"allowedScopes": all_scopes()})),
        )
        .await;
    expect_status(&repeat_patch, 200, "repeat identical full allow-list PATCH");
    let direct_cap_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'dev_token.scope_cap_updated'",
    )
    .bind(ws_direct)
    .fetch_one(&w.su)
    .await
    .expect("count direct scope cap audits");
    assert_eq!(
        direct_cap_audits, 1,
        "NULL -> Some(all) writes 1 audit row; repeating Some(all) writes 0 more"
    );
}

// ---------------------------------------------------------------------------
// 7. AC-10 — RLS FORCE, empty GUC, CHECK constraints, momo_app privileges
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6695)"]
async fn workspace_dev_access_policy_enforces_rls_force_check_constraints_and_momo_app_grants() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    // This test's premise: the switch starts at `admins` (증보 D13 made `members` the default).
    w.start_at_admins().await;
    let owner_a = w.person("owner", "이도현").await;
    let ws_b = seed_workspace(&w.su).await;
    let owner_b = w.person_in(ws_b, "owner", "강민호").await;

    // Seed policies in both workspaces via HTTP.
    expect_status(
        &w.patch_policy(&owner_a.jwt, json!({"policy": "members"}))
            .await,
        200,
        "seed ws A policy",
    );
    let seed_b = w
        .send(
            Method::PATCH,
            &dev_path(ws_b, ""),
            Some(&owner_b.jwt),
            Some(json!({"policy": "off"})),
        )
        .await;
    expect_status(&seed_b, 200, "seed ws B policy");

    // (1) relrowsecurity AND relforcerowsecurity are both true.
    let (rls, force_rls): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class c \
          JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = 'public' AND c.relname = 'workspace_dev_access_policy'",
    )
    .fetch_one(&w.su)
    .await
    .expect("read pg_class RLS flags");
    assert!(
        rls && force_rls,
        "workspace_dev_access_policy must have ENABLE + FORCE RLS"
    );

    // (2) Tenant isolation as `momo_app`: setting ws A sees only ws A (never ws B).
    let seen_in_a: Vec<Uuid> = with_tenant_tx(&w.app, w.ws, |conn| {
        Box::pin(async move {
            Ok::<_, DbError>(
                sqlx::query_scalar("SELECT workspace_id FROM workspace_dev_access_policy")
                    .fetch_all(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("read under ws A RLS");
    assert_eq!(
        seen_in_a,
        vec![w.ws],
        "ws A must never see ws B's policy row"
    );

    // (3) Empty `app.workspace_id = ''` yields 0 rows cleanly (no UUID cast error).
    let mut tx = w.app.begin().await.expect("begin tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true)")
        .execute(&mut *tx)
        .await
        .expect("set empty GUC");
    let empty_guc_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_dev_access_policy")
            .fetch_one(&mut *tx)
            .await
            .expect("empty GUC must return 0 rows, not a cast error");
    assert_eq!(empty_guc_count, 0);
    tx.rollback().await.expect("rollback empty GUC tx");

    // (4) `momo_app` holds SELECT/INSERT/UPDATE only — DELETE fails with 42501.
    let delete_err = with_tenant_tx(&w.app, w.ws, move |conn| {
        let ws = w.ws;
        Box::pin(async move {
            sqlx::query("DELETE FROM workspace_dev_access_policy WHERE workspace_id = $1")
                .bind(ws)
                .execute(&mut *conn)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .expect_err("momo_app DELETE on workspace_dev_access_policy must fail");
    let delete_err_text = format!("{delete_err:?}");
    assert!(
        delete_err_text.contains("42501") || delete_err_text.contains("permission denied"),
        "expected 42501 permission denied on DELETE, got {delete_err_text}"
    );

    // (5) DB CHECK constraints reject invalid policy, unknown scope, and missing `dev:identity`.
    for (label, sql) in [
        (
            "invalid policy",
            "UPDATE workspace_dev_access_policy SET policy = 'everyone' WHERE workspace_id = $1",
        ),
        (
            "unknown scope",
            "UPDATE workspace_dev_access_policy SET allowed_scopes = ARRAY['dev:identity', 'dev:work:reopen']::text[] WHERE workspace_id = $1",
        ),
        (
            "missing dev:identity",
            "UPDATE workspace_dev_access_policy SET allowed_scopes = ARRAY['dev:channels:read']::text[] WHERE workspace_id = $1",
        ),
    ] {
        let err = sqlx::query(sql)
            .bind(w.ws)
            .execute(&w.su)
            .await
            .expect_err(&format!("DB CHECK must reject {label}"));
        let code = err
            .as_database_error()
            .and_then(|db_err| db_err.code())
            .map(|c| c.into_owned());
        assert_eq!(
            code.as_deref(),
            Some("23514"),
            "DB CHECK for {label} should return SQLSTATE 23514, got {err:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// ADR-0216 증보 D13 · D15 · D16 · D29 (#6817) — every member by default, guests read only,
// scope combinations, the guest toggle, and the member → guest sweep
// ---------------------------------------------------------------------------

fn posted_id(reply: &Reply) -> Uuid {
    let body = reply.json();
    let raw = body["id"]
        .as_str()
        .or_else(|| body["message"]["id"].as_str())
        .unwrap_or_else(|| panic!("a posted message id in {body}"));
    Uuid::parse_str(raw).expect("message uuid")
}

impl World {
    async fn post_as(&self, bearer: &str, channel: Uuid, body: Value) -> Reply {
        self.send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{channel}/messages", self.ws),
            Some(bearer),
            Some(body),
        )
        .await
    }

    async fn get_as(&self, bearer: &str, path: &str) -> Reply {
        self.send(Method::GET, path, Some(bearer), None).await
    }

    /// One message inserted with plain SQL (the projection triggers fire as for the real
    /// writers): how a server-written notice or a mention lands without a sending route.
    async fn say_raw(&self, channel: Uuid, author: Uuid, body: &str, props: Value) -> Uuid {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
        )
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("bump channel_seq");
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
                                  author_member_id, type, body, props) \
             VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6, $7)",
        )
        .bind(id)
        .bind(self.ws)
        .bind(channel)
        .bind(seq)
        .bind(author)
        .bind(body)
        .bind(props)
        .execute(&self.su)
        .await
        .expect("seed message");
        id
    }

    async fn set_role_raw(&self, member: Uuid, role: &str) {
        sqlx::query(
            "UPDATE workspace_membership SET role = $3::membership_role \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(self.ws)
        .bind(member)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("change a role without any route");
    }

    async fn audit_rows(&self, action: &str) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = $2 ORDER BY id",
        )
        .bind(self.ws)
        .bind(action)
        .fetch_all(&self.su)
        .await
        .expect("read audit rows")
    }
}

/// R25 · 증보 D15: a read-dependent scope without every read scope, and a channel-restricted card
/// with 「새 DM 열기」 or 「멤버 보기」, are 400 `dev_scope_combination` and store nothing; the
/// coherent sets (read-only default, write with every read, a restricted card with search and
/// reactions) are issued. Remove the combination check and the 400s turn into 201s.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn scope_combinations_are_judged_at_issuance() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let member = w.person("member", "최민수").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[member.id]).await;
    let rows_before = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev'",
        )
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .expect("count dev rows")
    };
    let start = rows_before().await;
    for (what, body) in [
        (
            "send without the inbox",
            json!({"scopes": ["dev:channels:read", "dev:messages:read", "dev:messages:write"]}),
        ),
        (
            "work write without work read",
            json!({"scopes": ["dev:work:write"]}),
        ),
        (
            "work report without work read",
            json!({"scopes": ["dev:work:report"]}),
        ),
        ("search alone", json!({"scopes": ["dev:search"]})),
        (
            "reactions without messages",
            json!({"scopes": ["dev:channels:read", "dev:inbox:read", "dev:reactions:write"]}),
        ),
        (
            "a new DM on a restricted card",
            json!({"scopes": ["dev:channels:read", "dev:messages:read", "dev:inbox:read", "dev:dms:open"], "channelIds": [ch]}),
        ),
        (
            "the roster on a restricted card",
            json!({"scopes": ["dev:members:read"], "channelIds": [ch]}),
        ),
    ] {
        let mut request = json!({"name": what, "tool": "cli", "currentPassword": PASSWORD});
        for (key, value) in body.as_object().expect("object") {
            request[key] = value.clone();
        }
        let reply = w
            .send(
                Method::POST,
                &dev_path(w.ws, "/credentials"),
                Some(&member.jwt),
                Some(request),
            )
            .await;
        expect_code(&reply, 400, "dev_scope_combination", what);
    }
    assert_eq!(
        rows_before().await,
        start,
        "a refused combination stored a row"
    );

    // Coherent sets go through (a member, under the default switch).
    let _ = w
        .must_issue_card(&member, "읽기만", &read_only_scopes())
        .await;
    let _ = w.must_issue_card(&member, "전부", &all_scopes()).await;
    let restricted = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            Some(json!({
                "name": "고른 채널만", "tool": "grok_build", "currentPassword": PASSWORD,
                "scopes": ["dev:channels:read", "dev:messages:read", "dev:inbox:read", "dev:search", "dev:reactions:write", "dev:read-state:write"],
                "channelIds": [ch],
            })),
        )
        .await;
    expect_status(
        &restricted,
        201,
        "a restricted card with search and reactions",
    );
    assert_eq!(restricted.json()["tool"], "grok_build");
    let roster_only = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            Some(json!({
                "name": "명부만", "tool": "antigravity", "currentPassword": PASSWORD,
                "scopes": ["dev:members:read"],
            })),
        )
        .await;
    expect_status(&roster_only, 201, "the roster needs nothing else");
    assert_eq!(
        roster_only.json()["scopes"],
        json!(["dev:identity", "dev:members:read"])
    );
}

/// R32 · 증보 D14 2 · D29 · I-12 — the role ceiling on **every use**: a member's card that carries
/// every scope keeps working as a member; the moment the role becomes `guest` by a path that
/// sweeps nothing (a direct row update), the next request may read but not write — REST answers
/// 403 `dev_scope_denied`, the MCP lists no `oort_me_post` and refuses to call it, whoami shows the
/// write scopes as blocked. Back to member, the same (unrevoked) card writes again. Remove the
/// role check in the door and the guest's post is a 201.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn a_member_turned_guest_by_any_path_reads_only_on_the_next_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let holder = w.person("member", "최민수").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[holder.id]).await;
    let card = w.must_issue_card(&holder, "민수-전부", &all_scopes()).await;
    expect_status(
        &w.post_as(
            &card.secret,
            ch,
            json!({"body": "멤버일 때", "clientMsgId": Uuid::new_v4()}),
        )
        .await,
        201,
        "a member's card sends",
    );

    w.set_role_raw(holder.id, "guest").await;
    assert!(
        !w.is_token_revoked(card.id).await,
        "the raw path swept nothing"
    );
    let before = w.message_count(ch).await;
    expect_code(
        &w.post_as(
            &card.secret,
            ch,
            json!({"body": "게스트로는 못 보냄", "clientMsgId": Uuid::new_v4()}),
        )
        .await,
        403,
        "dev_scope_denied",
        "a guest's card sending",
    );
    let tools = mcp_tool_names(&w.mcp_rpc(&card.secret, "tools/list", json!({})).await);
    assert!(!tools.contains("oort_me_post"), "{tools:?}");
    assert!(tools.contains("oort_me_read"), "{tools:?}");
    let called = w
        .mcp_rpc(
            &card.secret,
            "tools/call",
            json!({"name": "oort_me_post", "arguments": {"channelId": ch, "body": "MCP로도 못 보냄", "clientMsgId": Uuid::new_v4()}}),
        )
        .await;
    assert!(
        called.status != 200
            || called.json()["error"].is_object()
            || called.json()["result"]["isError"] == json!(true),
        "the guest's MCP post is refused: {}",
        called.text()
    );
    assert_eq!(
        w.message_count(ch).await,
        before,
        "nothing was sent as a guest"
    );
    let me = w.whoami(&card.secret).await;
    expect_status(&me, 200, "a guest's whoami");
    let blocked: BTreeSet<String> = me.json()["cappedScopes"]
        .as_array()
        .expect("cappedScopes")
        .iter()
        .map(|scope| scope.as_str().expect("scope").to_string())
        .collect();
    assert!(blocked.contains("dev:messages:write"), "{blocked:?}");
    assert!(!blocked.contains("dev:messages:read"), "{blocked:?}");
    expect_status(
        &w.get_as(&card.secret, &format!("/v1/workspaces/{}/channels", w.ws))
            .await,
        200,
        "a guest's card still reads",
    );

    // Control: the same card, the role back to member — the write opens again (nothing was revoked).
    w.set_role_raw(holder.id, "member").await;
    expect_status(
        &w.post_as(
            &card.secret,
            ch,
            json!({"body": "다시 멤버", "clientMsgId": Uuid::new_v4()}),
        )
        .await,
        201,
        "the member's card sends again",
    );
}

/// 증보 D13 · D29 · T29: becoming a guest through the real role route ends the person's cards,
/// login lineages and waiting browser-login codes in the same transaction, and making the person
/// a member again revives none of them. Remove the sweep in the role change and the card answers
/// 200 again after the second change.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn becoming_a_guest_through_the_role_route_revokes_every_connection_for_good() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let holder = w.person("member", "최민수").await;
    let bystander = w.person("member", "정유진").await;
    let card = w.must_issue_card(&holder, "민수-전부", &all_scopes()).await;
    let read_card = w
        .must_issue_card(&holder, "민수-읽기", &read_only_scopes())
        .await;
    let other = w
        .must_issue_card(&bystander, "유진", &read_only_scopes())
        .await;
    // A waiting browser-login code of the holder (the shape an approval leaves).
    sqlx::query(
        "INSERT INTO dev_login_authorization \
           (workspace_id, member_id, request_nonce, client_id, redirect_uri, resource, \
            requested_scopes, approved_scopes, code_challenge, code_challenge_method, \
            status, code_hash, code_expires_at) \
         VALUES ($1, $2, gen_random_uuid(), 'oort-cli', 'http://127.0.0.1:24680/callback', \
                 'https://example.test/v1/mcp/me', ARRAY['dev:identity']::text[], \
                 ARRAY['dev:identity']::text[], 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'S256', 'approved', \
                 digest('pending-code', 'sha256'), now() + interval '60 seconds')",
    )
    .bind(w.ws)
    .bind(holder.id)
    .execute(&w.su)
    .await
    .expect("seed a waiting code");

    let demoted = w
        .send(
            Method::PATCH,
            &format!("/v1/workspaces/{}/members/{}/role", w.ws, holder.id),
            Some(&owner.jwt),
            Some(json!({"role": "guest"})),
        )
        .await;
    expect_status(&demoted, 200, "the owner makes the member a guest");
    assert!(
        w.is_token_revoked(card.id).await,
        "the full card is revoked"
    );
    assert!(
        w.is_token_revoked(read_card.id).await,
        "the read-only card is revoked too"
    );
    let waiting: String = sqlx::query_scalar(
        "SELECT status FROM dev_login_authorization WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(holder.id)
    .fetch_one(&w.su)
    .await
    .expect("read the waiting code");
    assert_eq!(waiting, "revoked", "the waiting code is burned");
    assert!(
        !w.is_token_revoked(other.id).await,
        "nobody else's card moved"
    );

    let promoted = w
        .send(
            Method::PATCH,
            &format!("/v1/workspaces/{}/members/{}/role", w.ws, holder.id),
            Some(&owner.jwt),
            Some(json!({"role": "member"})),
        )
        .await;
    expect_status(&promoted, 200, "a member again");
    expect_status(
        &w.whoami(&card.secret).await,
        401,
        "the full card stays dead",
    );
    expect_status(
        &w.whoami(&read_card.secret).await,
        401,
        "the read card stays dead",
    );
    expect_status(
        &w.whoami(&other.secret).await,
        200,
        "the bystander's card works",
    );
}

/// R32 · 증보 D29 · I-6: a guest's connection reads exactly what the same guest's app session
/// reads — the channel list (an uninvited channel absent from both), a channel's messages, a
/// thread, the inbox — and an uninvited channel's messages are refused alike.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn a_guests_connection_reads_what_the_guests_app_session_reads() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let guest = w.person("guest", "정유진").await;
    let invited = seed_channel(&w.su, w.ws, "public", &[owner.id, guest.id]).await;
    let uninvited = seed_channel(&w.su, w.ws, "public", &[owner.id]).await;
    let root = w
        .post_as(
            &owner.jwt,
            invited,
            json!({"body": "게스트도 보는 글", "clientMsgId": Uuid::new_v4()}),
        )
        .await;
    expect_status(&root, 201, "a root in the invited channel");
    let root_id = posted_id(&root);
    expect_status(
        &w.post_as(
            &owner.jwt,
            invited,
            json!({"body": "답글", "clientMsgId": Uuid::new_v4(), "rootId": root_id}),
        )
        .await,
        201,
        "a reply",
    );
    expect_status(
        &w.post_as(
            &owner.jwt,
            uninvited,
            json!({"body": "게스트는 못 보는 글", "clientMsgId": Uuid::new_v4()}),
        )
        .await,
        201,
        "a message in the uninvited channel",
    );
    // A server-written notice that names its owner: a guest reads the nameless copy (#6521).
    let notice = w
        .say_raw(
            invited,
            owner.id,
            "이도현님의 개인 에이전트예요",
            json!({"source": "server.subscription_agent.notice.v1", "subscription_notice": "non_owner"}),
        )
        .await;
    // A mention of the guest: an inbox item, so the inbox leg compares a real item.
    let mention = w
        .say_raw(
            invited,
            owner.id,
            "유진님 확인 부탁해요",
            json!({"mention_member_ids": [guest.id.to_string()]}),
        )
        .await;
    let card = w
        .must_issue_card(&guest, "유진-읽기", &read_only_scopes())
        .await;

    let channels_path = format!("/v1/workspaces/{}/channels", w.ws);
    let paths = [
        channels_path.clone(),
        format!("/v1/workspaces/{}/channels/{invited}/messages", w.ws),
        format!(
            "/v1/workspaces/{}/channels/{invited}/messages/{root_id}/replies",
            w.ws
        ),
        format!("/v1/workspaces/{}/inbox", w.ws),
    ];
    for path in &paths {
        let app = w.get_as(&guest.jwt, path).await;
        let dev = w.get_as(&card.secret, path).await;
        expect_status(&app, 200, &format!("app {path}"));
        expect_status(&dev, 200, &format!("dev {path}"));
        assert_eq!(
            dev.json(),
            app.json(),
            "the connection and the session differ on {path}"
        );
    }
    let history = w
        .get_as(
            &card.secret,
            &format!("/v1/workspaces/{}/channels/{invited}/messages", w.ws),
        )
        .await
        .text();
    assert!(
        history.contains(&notice.to_string()),
        "the notice is in the page"
    );
    assert!(
        !history.contains("이도현님의 개인 에이전트예요"),
        "the guest's connection reads the owner's name a guest's session does not"
    );
    assert!(
        history.contains("개인 에이전트예요. 팀이 함께 부르는 에이전트는"),
        "the guest-safe copy"
    );
    let inbox = w
        .get_as(&card.secret, &format!("/v1/workspaces/{}/inbox", w.ws))
        .await
        .text();
    assert!(
        inbox.contains(&mention.to_string()),
        "the inbox leg compared a real item: {inbox}"
    );
    let listed: Vec<String> = w.get_as(&card.secret, &channels_path).await.json()["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .map(|channel| channel["id"].as_str().expect("id").to_string())
        .collect();
    assert!(listed.contains(&invited.to_string()));
    assert!(
        !listed.contains(&uninvited.to_string()),
        "an uninvited channel is listed"
    );
    let foreign = format!("/v1/workspaces/{}/channels/{uninvited}/messages", w.ws);
    let app = w.get_as(&guest.jwt, &foreign).await;
    let dev = w.get_as(&card.secret, &foreign).await;
    assert_ne!(app.status, 200, "the app session read an uninvited channel");
    assert_eq!(
        dev.status,
        app.status,
        "an uninvited channel: {} vs {}",
        dev.text(),
        app.text()
    );
    assert!(!dev.text().contains("게스트는 못 보는 글"));
}

/// 증보 D16 · D29 · I-9: 「게스트의 연결 허용」 is stored, changed only through the dedicated route
/// (explicit `null` is 400, a member cannot change it), recorded as one audit row per change and
/// none for a no-op; off refuses a guest's connection (403 `dev_access_denied`, REST and MCP) and
/// a guest's issuance from the next request without revoking anything or touching a member; on
/// again, the same card works. A removed guest's card reads nothing.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn the_guest_toggle_refuses_guest_connections_from_the_next_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;
    let guest_card = w.must_issue_card(&guest, "유진", &read_only_scopes()).await;
    let member_card = w
        .must_issue_card(&member, "민수", &read_only_scopes())
        .await;
    expect_status(&w.whoami(&guest_card.secret).await, 200, "a guest's card");

    expect_status(
        &w.patch_policy(&owner.jwt, json!({"guestsAllowed": null}))
            .await,
        400,
        "explicit null",
    );
    expect_status(
        &w.patch_policy(&member.jwt, json!({"guestsAllowed": false}))
            .await,
        403,
        "a member cannot change it",
    );
    expect_status(
        &w.patch_policy(&guest_card.secret, json!({"guestsAllowed": false}))
            .await,
        403,
        "a developer token cannot change it",
    );
    let off = w
        .patch_policy(&owner.jwt, json!({"guestsAllowed": false}))
        .await;
    expect_status(&off, 200, "the owner turns guests off");
    assert_eq!(off.json()["guestsAllowed"], json!(false));
    assert_eq!(off.json()["revokedTokens"], json!(0));
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"guestsAllowed": false}))
            .await,
        200,
        "the same value again",
    );
    let rows = w.audit_rows("dev_token.guests_allowed_updated").await;
    assert_eq!(
        rows.len(),
        1,
        "one row per change, none for a no-op: {rows:?}"
    );
    assert_eq!(rows[0]["before"], json!(true));
    assert_eq!(rows[0]["after"], json!(false));

    expect_code(
        &w.whoami(&guest_card.secret).await,
        403,
        "dev_access_denied",
        "guest whoami",
    );
    let mcp = w.mcp_rpc(&guest_card.secret, "tools/list", json!({})).await;
    assert_eq!(mcp.status, 403, "{}", mcp.text());
    assert_eq!(mcp.json()["error"]["code"], "dev_access_denied");
    expect_code(
        &w.issue_card(&guest, "유진-새로", &read_only_scopes()).await,
        403,
        "dev_access_denied",
        "a guest's issuance",
    );
    assert!(
        !w.is_token_revoked(guest_card.id).await,
        "turning guests off revokes nothing"
    );
    expect_status(
        &w.whoami(&member_card.secret).await,
        200,
        "a member is untouched",
    );

    expect_status(
        &w.patch_policy(&owner.jwt, json!({"guestsAllowed": true}))
            .await,
        200,
        "on again",
    );
    expect_status(
        &w.whoami(&guest_card.secret).await,
        200,
        "the same guest card works again",
    );
    let tools = mcp_tool_names(&w.mcp_rpc(&guest_card.secret, "tools/list", json!({})).await);
    assert!(tools.contains("oort_me_read"));

    // A removed guest reads nothing (the door's own predicate).
    sqlx::query("UPDATE member SET deleted_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(w.ws)
        .bind(guest.id)
        .execute(&w.su)
        .await
        .expect("remove the guest");
    expect_status(
        &w.whoami(&guest_card.secret).await,
        401,
        "a removed guest's card",
    );
    expect_status(
        &w.get_as(
            &guest_card.secret,
            &format!("/v1/workspaces/{}/channels", w.ws),
        )
        .await,
        401,
        "a removed guest's channel list",
    );
}

/// D16 · D29 (#7447): the caller's policy and own list distinguish a pause from revocation.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7447)"]
async fn guest_pause_keeps_own_ids_until_deleted_or_the_workspace_switch_is_off() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "owner").await;
    let guest = w.person("guest", "guest").await;
    let member = w.person("member", "member").await;
    let scopes = read_only_scopes();
    let kept = w.must_issue_card(&guest, "keep", &scopes).await;
    let removed = w.must_issue_card(&guest, "remove", &scopes).await;
    let regular = w.must_issue_card(&member, "regular", &scopes).await;

    async fn check_mine(
        w: &World,
        who: &Person,
        policy: &str,
        guests_allowed: bool,
        can_create: bool,
        ids: &[Uuid],
    ) {
        let view = w.get_policy(who).await;
        expect_status(&view, 200, "read caller policy");
        let view = view.json();
        assert_eq!(view["policy"], policy);
        assert_eq!(view["guestsAllowed"], guests_allowed);
        assert_eq!(view["canCreate"], can_create);

        let list = w.get_as(&who.jwt, &dev_path(w.ws, "/credentials")).await;
        expect_status(&list, 200, "list my connections");
        let body = list.json();
        let rows = body["credentials"].as_array().expect("credentials");
        assert_eq!(rows.len(), ids.len());
        for id in ids {
            assert!(rows
                .iter()
                .any(|row| row["id"] == json!(id) && row["memberId"] == json!(who.id)));
        }
    }

    let both = [kept.id, removed.id];
    check_mine(&w, &guest, "members", true, true, &both).await;
    expect_status(&w.whoami(&kept.secret).await, 200, "before pause");
    let pause = w
        .patch_policy(&owner.jwt, json!({"guestsAllowed": false}))
        .await;
    expect_status(&pause, 200, "pause guests");
    assert_eq!(pause.json()["revokedTokens"], 0);
    check_mine(&w, &guest, "members", false, false, &both).await;
    check_mine(&w, &member, "members", false, true, &[regular.id]).await;
    expect_code(
        &w.whoami(&kept.secret).await,
        403,
        "dev_access_denied",
        "paused",
    );

    for (id, status) in [(regular.id, 404), (removed.id, 200)] {
        let reply = w
            .send(
                Method::DELETE,
                &dev_path(w.ws, &format!("/credentials/{id}")),
                Some(&guest.jwt),
                None,
            )
            .await;
        expect_status(&reply, status, "guest deleting during pause");
        if id == removed.id {
            assert_eq!(reply.json()["revokedNow"], true);
        }
    }
    check_mine(&w, &guest, "members", false, false, &[kept.id]).await;
    expect_status(
        &w.whoami(&regular.secret).await,
        200,
        "member still admitted",
    );

    let resume = w
        .patch_policy(&owner.jwt, json!({"guestsAllowed": true}))
        .await;
    expect_status(&resume, 200, "resume guests");
    check_mine(&w, &guest, "members", true, true, &[kept.id]).await;
    let restored = w.whoami(&kept.secret).await;
    expect_status(&restored, 200, "guest admitted again");
    assert_eq!(restored.json()["id"], json!(kept.id));
    expect_status(
        &w.whoami(&removed.secret).await,
        401,
        "deleted stays revoked",
    );

    // Narrow the switch while the guest is already paused. Both remaining cards must end.
    let pause = w
        .patch_policy(&owner.jwt, json!({"guestsAllowed": false}))
        .await;
    expect_status(&pause, 200, "pause guests again");
    assert_eq!(pause.json()["revokedTokens"], 0);
    let off = w.patch_policy(&owner.jwt, json!({"policy": "off"})).await;
    expect_status(&off, 200, "turn off all connections");
    assert_eq!(off.json()["revokedTokens"], 2);
    check_mine(&w, &guest, "off", false, false, &[]).await;
    let reopen = w
        .patch_policy(
            &owner.jwt,
            json!({"policy": "members", "guestsAllowed": true}),
        )
        .await;
    expect_status(&reopen, 200, "reopen");
    check_mine(&w, &guest, "members", true, true, &[]).await;
    expect_status(&w.whoami(&kept.secret).await, 401, "revoked by off");
}

/// 증보 D13: narrowing `members -> admins` sweeps a guest's connections too, in the same
/// transaction, and widening back revives none of them.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6817)"]
async fn narrowing_to_admins_sweeps_guest_connections_for_good() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let guest = w.person("guest", "정유진").await;
    let guest_card = w.must_issue_card(&guest, "유진", &read_only_scopes()).await;
    let owner_card = w.must_issue_card(&owner, "도현", &read_only_scopes()).await;
    let narrow = w
        .patch_policy(&owner.jwt, json!({"policy": "admins"}))
        .await;
    expect_status(&narrow, 200, "members -> admins");
    assert!(narrow.json()["revokedTokens"].as_u64().unwrap_or(0) >= 1);
    assert!(
        w.is_token_revoked(guest_card.id).await,
        "the guest's card is revoked"
    );
    assert!(
        !w.is_token_revoked(owner_card.id).await,
        "the owner's card stays"
    );
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"policy": "members"}))
            .await,
        200,
        "admins -> members",
    );
    expect_status(
        &w.whoami(&guest_card.secret).await,
        401,
        "the guest's card stays dead",
    );
}

/// #7445 (ADR-0216 D13 · D16 · D29): proves that existing read responses (`GET …/dev-access` and
/// `GET …/dev-access/credentials[?scope=all]`) cannot reliably derive policy-change impact counts
/// on their own (no owner role on credentials, login session collapses 2 token rows into 1 row,
/// and caller-only list is a subset), and that `POST …/dev-access/preview` supplies the exact
/// missing counts.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7445)"]
async fn existing_read_responses_cannot_derive_policy_impact_without_role_and_token_row_counts() {
    let _guard = test_lock().await;
    let w = World::boot_with_dev_oauth().await;
    let owner = w.person("owner", "이도현").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;

    let _owner_card = w
        .must_issue_card(&owner, "도현-카드", &read_only_scopes())
        .await;
    let _guest_card = w
        .must_issue_card(&guest, "유진-카드", &read_only_scopes())
        .await;

    // Member holds 1 browser-login session lineage (= 1 credential row in the list, 2 token rows).
    let ws_id = w.ws;
    let member_id = member.id;
    let _member_login = with_tenant_tx(&w.app, ws_id, move |conn| {
        Box::pin(async move {
            let new_login = NewDevLogin {
                label: "민수-세션".to_string(),
                tool: DevTool::Cli,
                client: CLIENT_ID.to_string(),
                device_name: Some("민수-맥북".to_string()),
                scopes: read_only_scopes().into_iter().map(str::to_string).collect(),
                channel_ids: None,
            };
            Ok::<_, DbError>(
                issue_dev_login_with_policy_in_tx(
                    conn,
                    ws_id,
                    member_id,
                    &new_login,
                    &WorkspaceDevAccessPolicy::default_unconfigured(),
                )
                .await?,
            )
        })
    })
    .await
    .expect("issue login tx")
    .expect("member login issued");

    // Existing list responses lack owner role and collapse the 2-row session into 1 entry.
    let list_mine = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner.jwt),
            None,
        )
        .await;
    expect_status(&list_mine, 200, "list mine");
    assert_eq!(
        list_mine.json()["credentials"]
            .as_array()
            .expect("array")
            .len(),
        1,
        "default list is only caller's subset, not workspace total"
    );

    let list_all = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner.jwt),
            None,
        )
        .await;
    expect_status(&list_all, 200, "list all");
    let creds = list_all.json()["credentials"]
        .as_array()
        .expect("credentials array")
        .clone();
    assert_eq!(creds.len(), 3, "2 cards + 1 collapsed session lineage");
    for cred in &creds {
        let obj = cred.as_object().expect("credential object");
        assert!(
            !obj.contains_key("role") && !obj.contains_key("memberRole"),
            "existing credential DTO omits owner role, so guest vs member vs owner cannot be inferred from it"
        );
    }

    // Preview fills the exact gap: 3 connections revoked, 4 token rows (2 cards + access + refresh).
    let preview = w.preview_policy(&owner.jwt, json!({"policy": "off"})).await;
    expect_status(&preview, 200, "preview off");
    assert_eq!(preview.json()["totalConnections"].as_u64(), Some(3));
    assert_eq!(preview.json()["revokedConnections"].as_u64(), Some(3));
    assert_eq!(preview.json()["revokedTokens"].as_u64(), Some(4));

    let applied = w.patch_policy(&owner.jwt, json!({"policy": "off"})).await;
    expect_status(&applied, 200, "apply off");
    assert_eq!(
        applied.json()["revokedTokens"].as_u64(),
        preview.json()["revokedTokens"].as_u64(),
        "preview revokedTokens matches PATCH revokedTokens (4 != collapsed list length 3)"
    );
}

/// #7445 (ADR-0216 D13 · D16 · D29): preview vs actual apply parity across all three required
/// scenarios — (1) 읽기 해제와 딸린 범위 (partially blocked, multi-scope dedup = 1 per connection),
/// (2) 게스트 끔 (suspended without revocation), and (3) 전체 끔 (revoked, matching `revokedTokens`
/// and pending OAuth logins) — while proving preview performs zero writes, revocations, or audits.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7445)"]
async fn policy_preview_matches_applied_impact_across_read_off_guest_off_and_all_off() {
    let _guard = test_lock().await;
    let w = World::boot_with_dev_oauth().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;

    // 1) Owner card: read + 2 dependent scopes (5 scopes will be capped at once -> count 1).
    let owner_card = w
        .must_issue_card(
            &owner,
            "도현-읽기쓰기검색",
            &[
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
                SCOPE_DEV_INBOX_READ,
                SCOPE_DEV_MESSAGES_WRITE,
                SCOPE_DEV_SEARCH,
            ],
        )
        .await;

    // 2) Admin browser-login session (1 connection, 2 token rows: access + refresh) holding
    //    read + reactions + read-state.
    let ws_id = w.ws;
    let admin_id = admin.id;
    let admin_login = with_tenant_tx(&w.app, ws_id, move |conn| {
        Box::pin(async move {
            let new_login = NewDevLogin {
                label: "서연-세션".to_string(),
                tool: DevTool::Cli,
                client: CLIENT_ID.to_string(),
                device_name: Some("서연-맥북".to_string()),
                scopes: vec![
                    SCOPE_DEV_IDENTITY.to_string(),
                    SCOPE_DEV_CHANNELS_READ.to_string(),
                    SCOPE_DEV_MESSAGES_READ.to_string(),
                    SCOPE_DEV_INBOX_READ.to_string(),
                    SCOPE_DEV_REACTIONS_WRITE.to_string(),
                    SCOPE_DEV_READ_STATE_WRITE.to_string(),
                ],
                channel_ids: None,
            };
            Ok::<_, DbError>(
                issue_dev_login_with_policy_in_tx(
                    conn,
                    ws_id,
                    admin_id,
                    &new_login,
                    &WorkspaceDevAccessPolicy::default_unconfigured(),
                )
                .await?,
            )
        })
    })
    .await
    .expect("issue admin login tx")
    .expect("admin login issued");

    // 3) Member card holding ONLY `dev:members:read` (+ implicit `dev:identity`) — unaffected
    //    when read + read-dependent scopes are turned off.
    let member_card = w
        .must_issue_card(&member, "민수-명부만", &[SCOPE_DEV_MEMBERS_READ])
        .await;

    // 4) Guest card holding read-only scopes.
    let guest_card = w
        .must_issue_card(&guest, "유진-읽기", &read_only_scopes())
        .await;

    // 5) Approved-but-unexchanged pending browser-login authorization for member.
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let authz_query = format!(
        "response_type=code&client_id={}&redirect_uri={}&scope={}&resource={}&state=p1&code_challenge={}&code_challenge_method=S256",
        pct(CLIENT_ID),
        pct(REDIRECT_URI),
        pct("dev:identity dev:channels:read"),
        pct(DEV_RESOURCE),
        pct(&challenge),
    );
    let authz = w
        .send(
            Method::GET,
            &format!("/v1/oauth/authorize?{authz_query}"),
            None,
            None,
        )
        .await;
    expect_status(&authz, 302, "authorize redirect");
    let signed_req =
        query_param(authz.header("location").expect("location"), "request").expect("request");
    let approve = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/authorization-requests/approve"),
            Some(&member.jwt),
            Some(json!({
                "request": signed_req,
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&approve, 200, "member approves pending login");

    // Baseline counts before any preview call.
    let policy_rows_before: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count policy rows before");
    let audit_rows_before: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'dev_token.%'",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count dev_token audit rows before");

    // Preview all three scenarios first and verify ZERO mutations / revocations / audits.
    let read_off_body = json!({"allowedScopes": [SCOPE_DEV_IDENTITY, SCOPE_DEV_MEMBERS_READ]});
    let preview_read_off = w.preview_policy(&owner.jwt, read_off_body.clone()).await;
    expect_status(&preview_read_off, 200, "preview read+dependents off");
    assert_eq!(preview_read_off.header("cache-control"), Some("no-store"));
    assert_eq!(
        preview_read_off.json(),
        json!({
            "current": {
                "policy": "members",
                "allowedScopes": all_scopes(),
                "guestsAllowed": true,
            },
            "proposed": {
                "policy": "members",
                "allowedScopes": [SCOPE_DEV_IDENTITY, SCOPE_DEV_MEMBERS_READ],
                "guestsAllowed": true,
            },
            "totalConnections": 4,
            "unchangedConnections": 1,
            "partiallyBlockedConnections": 3,
            "suspendedConnections": 0,
            "revokedConnections": 0,
            "revokedTokens": 0,
            "revokedPendingLogins": 0,
        })
    );

    let guest_off_body = json!({"guestsAllowed": false});
    let preview_guest_off = w.preview_policy(&owner.jwt, guest_off_body.clone()).await;
    expect_status(&preview_guest_off, 200, "preview guests off");
    assert_eq!(
        preview_guest_off.json(),
        json!({
            "current": {
                "policy": "members",
                "allowedScopes": all_scopes(),
                "guestsAllowed": true,
            },
            "proposed": {
                "policy": "members",
                "allowedScopes": all_scopes(),
                "guestsAllowed": false,
            },
            "totalConnections": 4,
            "unchangedConnections": 3,
            "partiallyBlockedConnections": 0,
            "suspendedConnections": 1,
            "revokedConnections": 0,
            "revokedTokens": 0,
            "revokedPendingLogins": 0,
        })
    );

    let all_off_body = json!({"policy": "off"});
    let preview_all_off = w.preview_policy(&owner.jwt, all_off_body.clone()).await;
    expect_status(&preview_all_off, 200, "preview all off");
    assert_eq!(
        preview_all_off.json(),
        json!({
            "current": {
                "policy": "members",
                "allowedScopes": all_scopes(),
                "guestsAllowed": true,
            },
            "proposed": {
                "policy": "off",
                "allowedScopes": all_scopes(),
                "guestsAllowed": true,
            },
            "totalConnections": 4,
            "unchangedConnections": 0,
            "partiallyBlockedConnections": 0,
            "suspendedConnections": 0,
            "revokedConnections": 4,
            "revokedTokens": 5,
            "revokedPendingLogins": 1,
        })
    );

    // Zero writes / revocations / audits from the three previews.
    let policy_rows_after_preview: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM workspace_dev_access_policy WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count policy rows after preview");
    assert_eq!(policy_rows_after_preview, policy_rows_before);
    let audit_rows_after_preview: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'dev_token.%'",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count dev_token audit rows after preview");
    assert_eq!(audit_rows_after_preview, audit_rows_before);
    for id in [
        owner_card.id,
        admin_login.access_token_id,
        admin_login.refresh_token_id,
        member_card.id,
        guest_card.id,
    ] {
        assert!(
            !w.is_token_revoked(id).await,
            "preview must revoke 0 tokens"
        );
    }
    let pending_status: String = sqlx::query_scalar(
        "SELECT status FROM dev_login_authorization WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(member.id)
    .fetch_one(&w.su)
    .await
    .expect("pending login status");
    assert_eq!(pending_status, "approved", "preview burns 0 pending logins");

    // --- Apply Scenario 1: 읽기 해제와 딸린 범위 ---
    let applied_read_off = w.patch_policy(&owner.jwt, read_off_body).await;
    expect_status(&applied_read_off, 200, "apply read+dependents off");
    assert_eq!(applied_read_off.json()["revokedTokens"].as_u64(), Some(0));

    let mut applied_unchanged = 0u64;
    let mut applied_partial = 0u64;
    for secret in [
        owner_card.secret.as_str(),
        admin_login.access.as_str(),
        member_card.secret.as_str(),
        guest_card.secret.as_str(),
    ] {
        let who = w.whoami(secret).await;
        expect_status(&who, 200, "whoami after cap narrowing");
        if who.json()["cappedScopes"]
            .as_array()
            .expect("cappedScopes")
            .is_empty()
        {
            applied_unchanged += 1;
        } else {
            applied_partial += 1;
        }
    }
    assert_eq!(
        applied_unchanged,
        preview_read_off.json()["unchangedConnections"]
            .as_u64()
            .unwrap()
    );
    assert_eq!(
        applied_partial,
        preview_read_off.json()["partiallyBlockedConnections"]
            .as_u64()
            .unwrap()
    );

    // Restore full scope cap before Scenario 2.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": all_scopes()}))
            .await,
        200,
        "restore all scopes",
    );

    // --- Apply Scenario 2: 게스트 끔 ---
    let applied_guest_off = w.patch_policy(&owner.jwt, guest_off_body).await;
    expect_status(&applied_guest_off, 200, "apply guests off");
    assert_eq!(applied_guest_off.json()["revokedTokens"].as_u64(), Some(0));

    let mut guest_off_unchanged = 0u64;
    let mut guest_off_suspended = 0u64;
    for secret in [
        owner_card.secret.as_str(),
        admin_login.access.as_str(),
        member_card.secret.as_str(),
        guest_card.secret.as_str(),
    ] {
        let who = w.whoami(secret).await;
        if who.status == 200 {
            guest_off_unchanged += 1;
        } else {
            expect_code(&who, 403, "dev_access_denied", "suspended guest connection");
            guest_off_suspended += 1;
        }
    }
    assert!(!w.is_token_revoked(guest_card.id).await);
    assert_eq!(
        guest_off_unchanged,
        preview_guest_off.json()["unchangedConnections"]
            .as_u64()
            .unwrap()
    );
    assert_eq!(
        guest_off_suspended,
        preview_guest_off.json()["suspendedConnections"]
            .as_u64()
            .unwrap()
    );

    // Restore guestsAllowed = true before Scenario 3.
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"guestsAllowed": true}))
            .await,
        200,
        "restore guestsAllowed",
    );

    // --- Apply Scenario 3: 전체 끔 ---
    let applied_all_off = w.patch_policy(&owner.jwt, all_off_body).await;
    expect_status(&applied_all_off, 200, "apply all off");
    assert_eq!(
        applied_all_off.json()["revokedTokens"].as_u64(),
        preview_all_off.json()["revokedTokens"].as_u64(),
        "applied revokedTokens must match preview revokedTokens (5)"
    );
    let mut all_off_revoked = 0u64;
    for secret in [
        owner_card.secret.as_str(),
        admin_login.access.as_str(),
        member_card.secret.as_str(),
        guest_card.secret.as_str(),
    ] {
        expect_status(&w.whoami(secret).await, 401, "revoked connection");
        all_off_revoked += 1;
    }
    assert_eq!(
        all_off_revoked,
        preview_all_off.json()["revokedConnections"]
            .as_u64()
            .unwrap()
    );
    let policy_audits = w.audit_rows("dev_token.policy_updated").await;
    let last_audit = policy_audits.last().expect("policy_updated audit");
    assert_eq!(
        last_audit["revoked_tokens"].as_u64(),
        preview_all_off.json()["revokedTokens"].as_u64()
    );
    assert_eq!(
        last_audit["revoked_pending_logins"].as_u64(),
        preview_all_off.json()["revokedPendingLogins"].as_u64()
    );
}

/// #7445 (ADR-0216 D13 · D16 · D29): authorization and tenant-isolation walls on
/// `POST …/dev-access/preview` — non-admins, guests, foreign workspaces, developer tokens,
/// narrow push tokens, and agents get 0 successes; owner/admin succeed and see only their
/// own workspace's connections; unbound/mismatched `app.workspace_id` fails closed.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7445)"]
async fn policy_preview_blocks_non_admins_foreign_workspaces_and_unbound_tenant_reads() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;
    let other_ws = seed_workspace(&w.su).await;
    let foreign_owner = w.person_in(other_ws, "owner", "타공간소유자").await;

    let owner_card = w
        .must_issue_card(&owner, "도현-카드", &read_only_scopes())
        .await;
    let _member_card = w
        .must_issue_card(&member, "민수-카드", &read_only_scopes())
        .await;
    // Issue 1 card in workspace B so cross-tenant leakage would change totalConnections.
    let foreign_card_reply = w
        .send(
            Method::POST,
            &dev_path(other_ws, "/credentials"),
            Some(&foreign_owner.jwt),
            Some(json!({
                "name": "타공간-카드",
                "tool": "cli",
                "scopes": read_only_scopes(),
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&foreign_card_reply, 201, "issue card in workspace B");

    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id]).await;
    let agent = seed_hosted_agent(&w.su, w.ws, owner.id, "bot", &[ch], true, false).await;
    let agent_bearer = agent.bearer.as_deref().expect("hosted agent bearer");
    let push_token = w.mint_push_token(&owner, "push-fetch-token").await;
    let body = json!({"policy": "admins"});

    // Negative controls: 0 successes for member, guest, foreign owner, dev token, push token, agent.
    expect_status(
        &w.preview_policy(&member.jwt, body.clone()).await,
        403,
        "member cannot preview",
    );
    expect_status(
        &w.preview_policy(&guest.jwt, body.clone()).await,
        403,
        "guest cannot preview",
    );
    expect_status(
        &w.preview_policy(&foreign_owner.jwt, body.clone()).await,
        403,
        "foreign workspace owner cannot preview",
    );
    expect_code(
        &w.preview_policy(&owner_card.secret, body.clone()).await,
        403,
        "dev_route_not_allowed",
        "developer token cannot preview",
    );
    expect_status(
        &w.preview_policy(&push_token, body.clone()).await,
        403,
        "narrow push token cannot preview",
    );
    expect_status(
        &w.preview_policy(agent_bearer, body.clone()).await,
        403,
        "agent bearer cannot preview",
    );

    // Positive controls: owner and admin succeed and count ONLY workspace A's 2 cards (never B's).
    for (who, label) in [(&owner, "owner"), (&admin, "admin")] {
        let ok = w.preview_policy(&who.jwt, body.clone()).await;
        expect_status(&ok, 200, &format!("{label} can preview"));
        assert_eq!(ok.json()["totalConnections"].as_u64(), Some(2), "{label}");
        assert_eq!(
            ok.json()["unchangedConnections"].as_u64(),
            Some(1),
            "{label}"
        );
        assert_eq!(ok.json()["revokedConnections"].as_u64(), Some(1), "{label}");
        assert_eq!(ok.json()["revokedTokens"].as_u64(), Some(1), "{label}");
    }

    // Foreign owner previews workspace B and sees ONLY workspace B's 1 card (never A's).
    let ws_b_preview = w
        .send(
            Method::POST,
            &dev_path(other_ws, "/preview"),
            Some(&foreign_owner.jwt),
            Some(json!({"policy": "off"})),
        )
        .await;
    expect_status(&ws_b_preview, 200, "foreign owner previews own workspace");
    assert_eq!(ws_b_preview.json()["totalConnections"].as_u64(), Some(1));
    assert_eq!(ws_b_preview.json()["revokedConnections"].as_u64(), Some(1));

    // Unbound or mismatched `app.workspace_id` fails closed at the domain helper.
    let mut unbound_tx = w.app.begin().await.expect("begin unbound tx");
    let unbound_err = preview_workspace_dev_access_policy_in_tx(
        &mut unbound_tx,
        w.ws,
        Some(DevAccessPolicy::Off),
        None,
        None,
    )
    .await
    .expect_err("unbound tenant must fail closed");
    assert!(
        unbound_err.to_string().contains("app.workspace_id"),
        "unexpected error: {unbound_err}"
    );
    let _ = unbound_tx.rollback().await;

    let mismatch_err = with_tenant_tx(&w.app, other_ws, move |conn| {
        Box::pin(async move {
            preview_workspace_dev_access_policy_in_tx(
                conn,
                w.ws,
                Some(DevAccessPolicy::Off),
                None,
                None,
            )
            .await
            .map_err(DbError::from)
        })
    })
    .await
    .expect_err("mismatched tenant binding must fail closed");
    assert!(
        mismatch_err.to_string().contains("app.workspace_id"),
        "unexpected error: {mismatch_err}"
    );
}

// ---------------------------------------------------------------------------
// 11. #7446 (mcp-E3, ADR-0216 D15~D16 · D26) — credential list `cappedScopes`
//     parity with `whoami`, unset / empty / partial caps, recovery without
//     reissue/revocation, and cross-tenant + channel-name isolation
// ---------------------------------------------------------------------------

fn find_credential_owned(reply: &Reply, id: Uuid) -> Value {
    let target = id.to_string();
    reply
        .json()
        .get("credentials")
        .and_then(Value::as_array)
        .expect("credentials array")
        .iter()
        .find(|item| item["id"].as_str() == Some(target.as_str()))
        .cloned()
        .unwrap_or_else(|| panic!("credential {id} missing from list: {}", reply.text()))
}

fn assert_unique_non_identity_scopes(scopes: &Value, context: &str) {
    let list = scopes
        .as_array()
        .unwrap_or_else(|| panic!("{context}: cappedScopes must be an array, got {scopes}"));
    let mut seen = BTreeSet::new();
    for entry in list {
        let s = entry
            .as_str()
            .unwrap_or_else(|| panic!("{context}: scope must be string, got {entry}"));
        assert_ne!(
            s, SCOPE_DEV_IDENTITY,
            "{context}: dev:identity must never appear in cappedScopes"
        );
        assert!(
            seen.insert(s),
            "{context}: duplicate blocked scope `{s}` in {list:?}"
        );
    }
}

/// #7446 (ADR-0216 D15~D16 · D26): in both own list (`GET …/credentials`) and privileged full
/// list (`GET …/credentials?scope=all`), `cappedScopes` for every live card and login session
/// matches `GET …/dev-access/self` (`whoami`) and MCP `oort_me_whoami` across:
///   1) unset cap (`allowed_scopes IS NULL`),
///   2) empty selectable allow-list (`allowedScopes: ["dev:identity"]`; `[]` is refused 400),
///   3) partial allow-list (`read_only`), and
///   4) recovery on re-widening back to all scopes — with 0 re-issuances, 0 permanent
///      revocations, `dev:identity` always remaining usable, and 0 duplicate blocked scopes.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7446)"]
async fn credential_list_capped_scopes_match_whoami_across_unset_empty_partial_and_recovery() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id, admin.id, member.id]).await;

    let member_scopes = vec![
        SCOPE_DEV_IDENTITY,
        SCOPE_DEV_CHANNELS_READ,
        SCOPE_DEV_MESSAGES_READ,
        SCOPE_DEV_MESSAGES_WRITE,
        SCOPE_DEV_INBOX_READ,
        SCOPE_DEV_SEARCH,
        SCOPE_DEV_DMS_OPEN,
    ];
    let member_card = w
        .must_issue_card(&member, "민수-카드-7446", &member_scopes)
        .await;

    let owner_session_scopes = vec![
        SCOPE_DEV_IDENTITY.to_string(),
        SCOPE_DEV_CHANNELS_READ.to_string(),
        SCOPE_DEV_MESSAGES_READ.to_string(),
        SCOPE_DEV_MESSAGES_WRITE.to_string(),
        SCOPE_DEV_INBOX_READ.to_string(),
    ];
    let owner_login = with_tenant_tx(&w.app, w.ws, {
        let scopes = owner_session_scopes.clone();
        move |conn| {
            Box::pin(async move {
                let ws_policy = load_workspace_dev_access_policy_in_tx(conn, w.ws).await?;
                issue_dev_login_with_policy_in_tx(
                    conn,
                    w.ws,
                    owner.id,
                    &NewDevLogin {
                        label: "도현-세션-7446".to_string(),
                        tool: DevTool::Cli,
                        client: "oort-cli".to_string(),
                        device_name: Some("oort CLI · macOS".to_string()),
                        scopes,
                        channel_ids: None,
                    },
                    &ws_policy,
                )
                .await
                .map(|res| res.expect("issue owner login"))
                .map_err(DbError::from)
            })
        }
    })
    .await
    .expect("owner login issued");

    // Snapshot initial DB token count (1 card + 2 lineage rows = 3) and createdAtMs.
    let initial_token_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev'")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .expect("count dev tokens");
    assert_eq!(
        initial_token_rows, 3,
        "1 card + 1 login lineage (access+refresh)"
    );

    let assert_phase = |phase: &str,
                        own_member: &Reply,
                        own_owner: &Reply,
                        all_owner: &Reply,
                        all_admin: &Reply,
                        member_whoami: &Reply,
                        owner_whoami: &Reply,
                        expected_member_capped: &[&str],
                        expected_owner_capped: &[&str]| {
        expect_status(own_member, 200, &format!("{phase}: member own list"));
        expect_status(own_owner, 200, &format!("{phase}: owner own list"));
        expect_status(all_owner, 200, &format!("{phase}: owner scope=all"));
        expect_status(all_admin, 200, &format!("{phase}: admin scope=all"));
        expect_status(
            member_whoami,
            200,
            &format!("{phase}: member whoami (dev:identity stays open)"),
        );
        expect_status(
            owner_whoami,
            200,
            &format!("{phase}: owner whoami (dev:identity stays open)"),
        );

        let member_me = member_whoami.json();
        let owner_me = owner_whoami.json();
        assert_eq!(
            member_me["cappedScopes"],
            json!(expected_member_capped),
            "{phase}: member whoami cappedScopes"
        );
        assert_eq!(
            owner_me["cappedScopes"],
            json!(expected_owner_capped),
            "{phase}: owner whoami cappedScopes"
        );
        assert_unique_non_identity_scopes(
            &member_me["cappedScopes"],
            &format!("{phase} member whoami"),
        );
        assert_unique_non_identity_scopes(
            &owner_me["cappedScopes"],
            &format!("{phase} owner whoami"),
        );

        // Member card in own list AND in owner/admin `?scope=all` matches `whoami`.
        for (list_name, list_reply) in [
            ("member own list", own_member),
            ("owner scope=all", all_owner),
            ("admin scope=all", all_admin),
        ] {
            let item = find_credential_owned(list_reply, member_card.id);
            assert_eq!(
                item["scopes"], member_me["scopes"],
                "{phase} {list_name}: member granted scopes unchanged"
            );
            assert_eq!(
                item["cappedScopes"], member_me["cappedScopes"],
                "{phase} {list_name}: member cappedScopes must match whoami"
            );
            assert_unique_non_identity_scopes(
                &item["cappedScopes"],
                &format!("{phase} {list_name} member"),
            );
        }

        // Owner login session in own list AND in owner/admin `?scope=all` matches `whoami`.
        for (list_name, list_reply) in [
            ("owner own list", own_owner),
            ("owner scope=all", all_owner),
            ("admin scope=all", all_admin),
        ] {
            let item = find_credential_owned(list_reply, owner_login.session_id);
            assert_eq!(
                item["scopes"], owner_me["scopes"],
                "{phase} {list_name}: owner granted scopes unchanged"
            );
            assert_eq!(
                item["cappedScopes"], owner_me["cappedScopes"],
                "{phase} {list_name}: owner cappedScopes must match whoami"
            );
            assert_unique_non_identity_scopes(
                &item["cappedScopes"],
                &format!("{phase} {list_name} owner"),
            );
        }
    };

    // --- Phase 1: 미설정 (no policy row / allowed_scopes IS NULL) ---
    let own_member_1 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            None,
        )
        .await;
    let own_owner_1 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_owner_1 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_admin_1 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&admin.jwt),
            None,
        )
        .await;
    let member_whoami_1 = w.whoami(&member_card.secret).await;
    let owner_whoami_1 = w.whoami(&owner_login.access).await;
    assert_phase(
        "unset",
        &own_member_1,
        &own_owner_1,
        &all_owner_1,
        &all_admin_1,
        &member_whoami_1,
        &owner_whoami_1,
        &[],
        &[],
    );
    let initial_member_created_at = find_credential_owned(&own_member_1, member_card.id)
        ["createdAtMs"]
        .as_i64()
        .expect("member createdAtMs");
    let initial_owner_created_at = find_credential_owned(&own_owner_1, owner_login.session_id)
        ["createdAtMs"]
        .as_i64()
        .expect("owner createdAtMs");

    // --- Phase 2: 빈 허용 목록 (selectable scopes = 0 -> `["dev:identity"]`; literal `[]` refused 400) ---
    expect_status(
        &w.patch_policy(&owner.jwt, json!({"allowedScopes": []}))
            .await,
        400,
        "omitting dev:identity in allowedScopes is 400",
    );
    let empty_cap = w
        .patch_policy(&owner.jwt, json!({"allowedScopes": [SCOPE_DEV_IDENTITY]}))
        .await;
    expect_status(&empty_cap, 200, "set identity-only allow-list");
    assert_eq!(empty_cap.json()["revokedTokens"].as_u64(), Some(0));

    let own_member_2 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            None,
        )
        .await;
    let own_owner_2 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_owner_2 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_admin_2 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&admin.jwt),
            None,
        )
        .await;
    let member_whoami_2 = w.whoami(&member_card.secret).await;
    let owner_whoami_2 = w.whoami(&owner_login.access).await;
    assert_phase(
        "empty_allow_list",
        &own_member_2,
        &own_owner_2,
        &all_owner_2,
        &all_admin_2,
        &member_whoami_2,
        &owner_whoami_2,
        &[
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_INBOX_READ,
            SCOPE_DEV_SEARCH,
            SCOPE_DEV_DMS_OPEN,
        ],
        &[
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_INBOX_READ,
        ],
    );

    // --- Phase 3: 일부 허용 (read-only cap; write / search / dms:open blocked) ---
    let partial_cap = w
        .patch_policy(&owner.jwt, json!({"allowedScopes": read_only_scopes()}))
        .await;
    expect_status(&partial_cap, 200, "set partial read-only allow-list");
    assert_eq!(partial_cap.json()["revokedTokens"].as_u64(), Some(0));

    let own_member_3 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            None,
        )
        .await;
    let own_owner_3 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_owner_3 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_admin_3 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&admin.jwt),
            None,
        )
        .await;
    let member_whoami_3 = w.whoami(&member_card.secret).await;
    let owner_whoami_3 = w.whoami(&owner_login.access).await;
    assert_phase(
        "partial_allow_list",
        &own_member_3,
        &own_owner_3,
        &all_owner_3,
        &all_admin_3,
        &member_whoami_3,
        &owner_whoami_3,
        &[
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_SEARCH,
            SCOPE_DEV_DMS_OPEN,
        ],
        &[SCOPE_DEV_MESSAGES_WRITE],
    );
    // MCP `oort_me_whoami` also agrees with the list's `cappedScopes`.
    let mcp_whoami = w
        .mcp_rpc(
            &member_card.secret,
            "tools/call",
            json!({"name": "oort_me_whoami", "arguments": {}}),
        )
        .await;
    expect_status(&mcp_whoami, 200, "MCP oort_me_whoami under partial cap");
    assert_eq!(
        mcp_whoami.json()["result"]["structuredContent"]["cappedScopes"],
        find_credential_owned(&own_member_3, member_card.id)["cappedScopes"],
        "MCP whoami cappedScopes must match list cappedScopes"
    );
    // Blocked write actually fails with 403 `dev_scope_capped` while capped.
    let blocked_write = w
        .send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{ch}/messages", w.ws),
            Some(&member_card.secret),
            Some(json!({"body": "상한 중 차단될 글", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    expect_code(
        &blocked_write,
        403,
        "dev_scope_capped",
        "write blocked under partial cap",
    );

    // --- Phase 4: 상한 해제 → 같은 연결 회복, 재발급 0건, 영구 폐기 0건 ---
    let widen = w
        .patch_policy(&owner.jwt, json!({"allowedScopes": all_scopes()}))
        .await;
    expect_status(&widen, 200, "widen scope cap back to all scopes");
    assert_eq!(widen.json()["revokedTokens"].as_u64(), Some(0));

    let own_member_4 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&member.jwt),
            None,
        )
        .await;
    let own_owner_4 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_owner_4 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner.jwt),
            None,
        )
        .await;
    let all_admin_4 = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&admin.jwt),
            None,
        )
        .await;
    let member_whoami_4 = w.whoami(&member_card.secret).await;
    let owner_whoami_4 = w.whoami(&owner_login.access).await;
    assert_phase(
        "restored",
        &own_member_4,
        &own_owner_4,
        &all_owner_4,
        &all_admin_4,
        &member_whoami_4,
        &owner_whoami_4,
        &[],
        &[],
    );
    // Same connection identities & timestamps preserved; 0 new token rows (0 re-issuances)
    // and 0 revoked rows (0 permanent revocations).
    assert_eq!(
        find_credential_owned(&own_member_4, member_card.id)["createdAtMs"].as_i64(),
        Some(initial_member_created_at)
    );
    assert_eq!(
        find_credential_owned(&own_owner_4, owner_login.session_id)["createdAtMs"].as_i64(),
        Some(initial_owner_created_at)
    );
    let final_token_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev'")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .expect("count final dev tokens");
    let revoked_token_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id = $1 AND kind = 'dev' AND revoked_at IS NOT NULL",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("count revoked dev tokens");
    assert_eq!(
        final_token_rows, initial_token_rows,
        "0 re-issuances across narrow + widen"
    );
    assert_eq!(
        revoked_token_rows, 0,
        "0 permanent revocations across narrow + widen"
    );
    // Same card can post again immediately without re-issuance.
    let recovered_write = w
        .send(
            Method::POST,
            &format!("/v1/workspaces/{}/channels/{ch}/messages", w.ws),
            Some(&member_card.secret),
            Some(json!({"body": "상한 해제 후 회복된 글", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    expect_status(
        &recovered_write,
        201,
        "same connection recovers write after cap lifts",
    );
}

/// #7446 (ADR-0216 D15~D16 · D26): credential lists never bleed another workspace's scope cap,
/// never expose restricted channel names or channel UUIDs, enforce `?scope=all` admin-only and
/// cross-workspace walls, and fail closed when `app.workspace_id` is unbound or mismatched.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7446)"]
async fn credential_list_isolates_foreign_workspace_policy_hides_channel_names_and_enforces_scope_all(
) {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner_a = w.person("owner", "이도현").await;
    let member_a = w.person("member", "최민수").await;

    let ws_b = seed_workspace(&w.su).await;
    let owner_b = w.person_in(ws_b, "owner", "타공간소유자").await;

    // Seed a private channel with a distinctive sentinel name and restrict member_a's card to it.
    let secret_channel_name = "secret-channel-7446-never-leak";
    let ch_a = seed_channel(&w.su, w.ws, "private", &[owner_a.id, member_a.id]).await;
    sqlx::query("UPDATE channel SET name = $2 WHERE id = $1")
        .bind(ch_a)
        .bind(secret_channel_name)
        .execute(&w.su)
        .await
        .expect("set sentinel channel name");

    let member_card_reply = w
        .send(
            Method::POST,
            &dev_path(w.ws, "/credentials"),
            Some(&member_a.jwt),
            Some(json!({
                "name": "한정-카드-A",
                "tool": "claude_code",
                "scopes": [
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_MESSAGES_WRITE,
                    SCOPE_DEV_INBOX_READ,
                ],
                "channelIds": [ch_a],
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&member_card_reply, 201, "issue restricted card in A");
    let card_a_id =
        Uuid::parse_str(member_card_reply.json()["id"].as_str().expect("card A id")).expect("uuid");

    let card_b_reply = w
        .send(
            Method::POST,
            &dev_path(ws_b, "/credentials"),
            Some(&owner_b.jwt),
            Some(json!({
                "name": "카드-B",
                "tool": "cli",
                "scopes": [
                    SCOPE_DEV_IDENTITY,
                    SCOPE_DEV_CHANNELS_READ,
                    SCOPE_DEV_MESSAGES_READ,
                    SCOPE_DEV_MESSAGES_WRITE,
                    SCOPE_DEV_INBOX_READ,
                ],
                "currentPassword": PASSWORD,
            })),
        )
        .await;
    expect_status(&card_b_reply, 201, "issue card in B");
    let card_b_id =
        Uuid::parse_str(card_b_reply.json()["id"].as_str().expect("card B id")).expect("uuid");

    // Narrow workspace B to identity-only while workspace A stays uncapped.
    let cap_b = w
        .send(
            Method::PATCH,
            &dev_path(ws_b, ""),
            Some(&owner_b.jwt),
            Some(json!({"allowedScopes": [SCOPE_DEV_IDENTITY]})),
        )
        .await;
    expect_status(&cap_b, 200, "cap workspace B to identity-only");

    // Workspace A lists remain completely uncapped AND leak neither channel name nor channel UUID.
    let list_a_own = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&member_a.jwt),
            None,
        )
        .await;
    let list_a_all = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner_a.jwt),
            None,
        )
        .await;
    expect_status(&list_a_own, 200, "A own list");
    expect_status(&list_a_all, 200, "A scope=all");
    for (label, reply) in [("A own", &list_a_own), ("A all", &list_a_all)] {
        let raw = reply.text();
        assert!(
            !raw.contains(secret_channel_name),
            "{label} must never expose restricted channel name: {raw}"
        );
        assert!(
            !raw.contains(&ch_a.to_string()),
            "{label} must never expose restricted channel id: {raw}"
        );
        let item = find_credential_owned(reply, card_a_id);
        assert_eq!(item["channelRestricted"], json!(true), "{label}");
        assert_eq!(
            item["cappedScopes"],
            json!([]),
            "{label}: workspace B's cap must not bleed into workspace A"
        );
    }

    // Workspace B lists reflect ONLY workspace B's identity-only cap.
    let list_b_own = w
        .send(
            Method::GET,
            &dev_path(ws_b, "/credentials"),
            Some(&owner_b.jwt),
            None,
        )
        .await;
    expect_status(&list_b_own, 200, "B own list");
    assert_eq!(
        find_credential_owned(&list_b_own, card_b_id)["cappedScopes"],
        json!([
            SCOPE_DEV_CHANNELS_READ,
            SCOPE_DEV_MESSAGES_READ,
            SCOPE_DEV_MESSAGES_WRITE,
            SCOPE_DEV_INBOX_READ,
        ])
    );

    // Reverse direction: widen B back to all scopes and cap A to read-only -> B stays uncapped
    // while A reflects A's partial cap (bidirectional tenant-policy isolation).
    expect_status(
        &w.send(
            Method::PATCH,
            &dev_path(ws_b, ""),
            Some(&owner_b.jwt),
            Some(json!({"allowedScopes": all_scopes()})),
        )
        .await,
        200,
        "widen workspace B",
    );
    expect_status(
        &w.patch_policy(&owner_a.jwt, json!({"allowedScopes": read_only_scopes()}))
            .await,
        200,
        "cap workspace A to read-only",
    );
    let list_a_after = w
        .send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner_a.jwt),
            None,
        )
        .await;
    let list_b_after = w
        .send(
            Method::GET,
            &dev_path(ws_b, "/credentials"),
            Some(&owner_b.jwt),
            None,
        )
        .await;
    expect_status(&list_a_after, 200, "A all list after A cap");
    expect_status(&list_b_after, 200, "B own list after B widen");
    assert_eq!(
        find_credential_owned(&list_a_after, card_a_id)["cappedScopes"],
        json!([SCOPE_DEV_MESSAGES_WRITE])
    );
    assert_eq!(
        find_credential_owned(&list_b_after, card_b_id)["cappedScopes"],
        json!([])
    );

    // Negative controls: member cannot call `?scope=all`; foreign owner cannot list workspace A.
    expect_status(
        &w.send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&member_a.jwt),
            None,
        )
        .await,
        403,
        "member cannot list scope=all",
    );
    expect_status(
        &w.send(
            Method::GET,
            &dev_path(w.ws, "/credentials"),
            Some(&owner_b.jwt),
            None,
        )
        .await,
        403,
        "foreign owner cannot list A own",
    );
    expect_status(
        &w.send(
            Method::GET,
            &dev_path(w.ws, "/credentials?scope=all"),
            Some(&owner_b.jwt),
            None,
        )
        .await,
        403,
        "foreign owner cannot list A scope=all",
    );

    // Domain-level fail-closed check: unbound or mismatched `app.workspace_id` errors out.
    let mut unbound_tx = w.app.begin().await.expect("begin unbound tx");
    let unbound_err = list_dev_credentials_in_tx(&mut unbound_tx, w.ws, DevListScope::All)
        .await
        .expect_err("unbound tenant must fail closed");
    assert!(
        unbound_err.to_string().contains("app.workspace_id"),
        "unexpected error: {unbound_err}"
    );
    let _ = unbound_tx.rollback().await;

    let mismatch_err = with_tenant_tx(&w.app, ws_b, move |conn| {
        Box::pin(async move {
            list_dev_credentials_in_tx(conn, w.ws, DevListScope::All)
                .await
                .map_err(DbError::from)
        })
    })
    .await
    .expect_err("mismatched tenant must fail closed");
    assert!(
        mismatch_err.to_string().contains("app.workspace_id"),
        "unexpected error: {mismatch_err}"
    );
}
