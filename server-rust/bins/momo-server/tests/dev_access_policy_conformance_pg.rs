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
//! | `untouched_workspace_defaults_to_admins_uncapped_and_switch_applies_on_next_request` | AC-1, AC-2, AC-9, AC-11, AC-12: absent row = `admins` + all scopes; dynamic switch applies on next request; non-admin never sees others' credentials | switch reverts to fixed `DEV_FIXED_POLICY`, or read route exposes others' credentials |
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
    issue_dev_login_with_policy_in_tx, load_workspace_dev_access_policy_in_tx, DevAccessPolicy,
    DevTool, NewDevLogin, WorkspaceDevAccessPolicy, DEV_SCOPES, SCOPE_DEV_CHANNELS_READ,
    SCOPE_DEV_IDENTITY, SCOPE_DEV_INBOX_READ, SCOPE_DEV_MESSAGES_READ, SCOPE_DEV_MESSAGES_WRITE,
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

    async fn patch_policy(&self, bearer: &str, body: Value) -> Reply {
        self.send(
            Method::PATCH,
            &dev_path(self.ws, ""),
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
async fn untouched_workspace_defaults_to_admins_uncapped_and_switch_applies_on_next_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let member = w.person("member", "최민수").await;
    let guest = w.person("guest", "정유진").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id, member.id]).await;

    // Untouched workspace: zero rows in workspace_dev_access_policy -> default `admins` + all scopes.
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

    for (who, role, can_create, can_manage_all) in [
        (&owner, "owner", true, true),
        (&admin, "admin", true, true),
        (&member, "member", false, false),
        (&guest, "guest", false, false),
    ] {
        let reply = w.get_policy(who).await;
        expect_status(&reply, 200, &format!("GET /dev-access as {role}"));
        assert_eq!(
            reply.json(),
            json!({
                "policy": "admins",
                "allowedScopes": all_scopes(),
                "canCreate": can_create,
                "canManageAll": can_manage_all,
            }),
            "default policy view for {role}"
        );
    }

    // Under default `admins`, member cannot issue and cannot list others' credentials.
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

    // Guest is NEVER admitted even under `members`.
    assert_eq!(w.get_policy(&guest).await.json()["canCreate"], json!(false));
    expect_code(
        &w.issue_card(&guest, "유진-불가", &read_only_scopes()).await,
        403,
        "dev_access_denied",
        "guest refused under members",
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
    let owner = w.person("owner", "이도현").await;
    let admin = w.person("admin", "박서연").await;
    let ch = seed_channel(&w.su, w.ws, "public", &[owner.id, admin.id]).await;

    // `dev:identity` (required for whoami / self-logout) cannot be removed from the cap,
    // and explicit `null` is refused fail-closed -> 400.
    for bad_cap in [
        json!({"allowedScopes": null}),
        json!({"allowedScopes": []}),
        json!({"allowedScopes": [SCOPE_DEV_CHANNELS_READ, SCOPE_DEV_MESSAGES_READ]}),
        json!({"allowedScopes": [SCOPE_DEV_IDENTITY, "dev:search"]}),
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
    assert_eq!(
        capped_whoami.json()["cappedScopes"],
        json!([SCOPE_DEV_MESSAGES_WRITE])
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
        json!([SCOPE_DEV_MESSAGES_WRITE])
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
            pct("dev:identity dev:channels:read dev:messages:write"),
            pct(DEV_RESOURCE),
            pct(challenge),
        )
    };

    let write_approved_scopes = vec![
        SCOPE_DEV_IDENTITY,
        SCOPE_DEV_CHANNELS_READ,
        SCOPE_DEV_MESSAGES_WRITE,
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
            "UPDATE workspace_dev_access_policy SET allowed_scopes = ARRAY['dev:identity', 'dev:search']::text[] WHERE workspace_id = $1",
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
