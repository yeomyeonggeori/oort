//! #6853 — the worker's single GitHub gate (ADR-0205 증보 2026-12-10 §2-3 · invariants 2-4 · A2-A4,
//! ADR-0235 D8 · D9) against a loopback mock GitHub and an isolated PostgreSQL.
//!
//! DB-backed and `#[ignore]`d like its siblings:
//!
//! ```text
//! DATABASE_URL=postgres://…/momo cargo test -p momo-agent-worker --test github_gate_pg -- --ignored --test-threads=1
//! ```
//!
//! The App key is a throwaway RSA key made by `openssl` when the binary starts (no key is committed);
//! without `openssl` the suite fails and says so. The mock verifies every App JWT (RS256, issuer,
//! lifetime) with the matching public key.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `a_read_mints_one_narrowed_token_reads_and_revokes_it` | widen the mint body (a second repository, another permission, no `repository_ids`) / drop the revoke / log, audit or answer a token, the key or the path |
//! | `the_read_door_is_shut_by_default_and_calls_nothing` | read without the switch, or read GitHub before the switch |
//! | `another_workspaces_unlinked_suspended_or_unknown_repository_is_one_code_and_no_call` | skip the workspace / link / suspend check, or tell the misses apart |
//! | `a_path_or_ref_that_leaves_the_repository_is_refused_before_any_call` | drop the normalisation or the ref check |
//! | `every_failed_read_after_a_mint_still_revokes_and_no_redirect_is_followed` | revoke only on success / follow a redirect / hand back an oversized file or a directory listing |
//! | `a_grant_wider_than_asked_is_revoked_and_refused` | trust the minted grant |
//! | `the_permission_check_uses_the_app_jwt_only_and_writes_no_grant` | mint a token for the check / write the answer into the stored grant / read another workspace's installation |
//! | `without_the_key_or_with_a_wrong_key_nothing_is_called` | call GitHub before the key opens |
//! | `the_default_egress_policy_refuses_a_loopback_github` | build the client outside the egress guard |
//! | `a_call_whose_audit_line_cannot_be_written_is_refused` | answer although the audit line failed |

use std::io::Write as _;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use momo_agent_worker::egress::SystemLookup;
use momo_agent_worker::github_gate::{
    BranchRulesInput, BranchRulesSummary, GateAnswer, GateCaller, GateJob, GateRefusal, GithubGate,
    GithubGateConfig, RepoReadInput, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS,
    GITHUB_GATE_JOB_RETENTION_DAYS, MAX_REPO_FILE_BYTES,
};
use momo_db::{with_tenant_tx, PgPool};
use momo_settings::github_app::{seal_github_secret, GithubSecretSlot};
use momo_settings::github_gate_job::{
    claim_github_gate_job, complete_github_gate_job_failure, complete_github_gate_job_success,
    enqueue_github_gate_job, purge_completed_github_gate_jobs_before, read_github_gate_job,
    GithubGateJobAnswer, GithubGateJobInput, GithubGateJobState, GithubGateOutcomeCode,
};
use momo_settings::EgressPolicy;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, momo_worker_pool_with_max,
    superuser_pool, test_lock,
};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

const MASTER: &str = "github-gate-6853-master-key-MARKER";
const APP_ID: i64 = 4242;
const FILE_BODY: &[u8] = b"# widgets\nFILE-BODY-MARKER-6853\n";
/// GitHub's classic shape: `ghs_` + 36 characters, built at run time (a literal of that shape is what
/// a secret scanner looks for).
fn fixed_token() -> String {
    let token = format!("{}{}", "ghs_", "FIXEDLENGTHTOKENMARKER6853abcdefghij");
    assert_eq!(token.len(), 40, "the classic shape is 40 characters");
    token
}
/// The variable-length shape (since 2026-04): no length is assumed anywhere.
fn variable_token() -> String {
    format!(
        "ghs_{APP_ID}_eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.VARIABLETOKENMARKER6853{}.sig_{}",
        "x".repeat(300),
        "y".repeat(77)
    )
}

// --- the throwaway App key ------------------------------------------------------

fn rsa_pair() -> &'static (String, String) {
    static PAIR: OnceLock<(String, String)> = OnceLock::new();
    PAIR.get_or_init(|| {
        let private = Command::new("openssl")
            .args(["genrsa", "2048"])
            .stderr(Stdio::null())
            .output()
            .expect("this suite makes a throwaway RSA key with `openssl genrsa` (no key is committed): install openssl");
        assert!(private.status.success(), "openssl genrsa failed");
        let pem = String::from_utf8(private.stdout).expect("utf-8 pem");
        let mut child = Command::new("openssl")
            .args(["rsa", "-pubout"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("openssl rsa -pubout");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(pem.as_bytes())
            .expect("write pem");
        let public = child.wait_with_output().expect("public key");
        assert!(public.status.success(), "openssl rsa -pubout failed");
        (pem, String::from_utf8(public.stdout).expect("utf-8 public"))
    })
}

/// A 40-character run from the middle of the private key: if any of it shows up, the key leaked.
fn pem_marker() -> String {
    let body: String = rsa_pair()
        .0
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    body[100..140].to_string()
}

// --- the mock GitHub ----------------------------------------------------------------

#[derive(Clone)]
enum ContentsReply {
    File,
    Huge,
    Redirect,
    Directory,
    Missing,
}

#[derive(Clone)]
enum BranchRulesReply {
    Json(Value),
    Missing,
    Redirect,
}

struct MockState {
    base: Mutex<String>,
    token: String,
    granted: Value,
    installation_permissions: Value,
    contents: ContentsReply,
    branch_rules: BranchRulesReply,
    requests: Mutex<Vec<(String, String)>>,
    mint_bodies: Mutex<Vec<Value>>,
    jwt_seen: Mutex<usize>,
    jwt_problems: Mutex<Vec<String>>,
    contents_bearers: Mutex<Vec<String>>,
    revoked_with: Mutex<Vec<String>>,
    followed: Mutex<usize>,
}

struct Mock {
    state: Arc<MockState>,
    base: String,
}

impl Mock {
    fn requests(&self) -> Vec<(String, String)> {
        self.state.requests.lock().unwrap().clone()
    }
    fn mint_bodies(&self) -> Vec<Value> {
        self.state.mint_bodies.lock().unwrap().clone()
    }
    fn revoked_with(&self) -> Vec<String> {
        self.state.revoked_with.lock().unwrap().clone()
    }
}

fn verify_jwt(state: &MockState, headers: &HeaderMap) {
    *state.jwt_seen.lock().unwrap() += 1;
    let Some(jwt) = bearer(headers) else {
        state.jwt_problems.lock().unwrap().push("no bearer".into());
        return;
    };
    let key = jsonwebtoken::DecodingKey::from_rsa_pem(rsa_pair().1.as_bytes()).expect("public key");
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::RS256);
    validation.set_issuer(&[APP_ID.to_string()]);
    validation.set_required_spec_claims(&["exp", "iat", "iss"]);
    match jsonwebtoken::decode::<Value>(&jwt, &key, &validation) {
        Ok(data) => {
            let iat = data.claims["iat"].as_i64().unwrap_or(i64::MAX);
            let exp = data.claims["exp"].as_i64().unwrap_or(i64::MAX);
            let now = chrono::Utc::now().timestamp();
            if exp - iat > 600 || iat > now || exp <= now {
                state
                    .jwt_problems
                    .lock()
                    .unwrap()
                    .push(format!("lifetime iat={iat} exp={exp} now={now}"));
            }
        }
        Err(error) => state.jwt_problems.lock().unwrap().push(format!("{error}")),
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(str::to_string)
}

async fn handle(
    State(state): State<Arc<MockState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = uri.path().to_string();
    let shown = match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.clone(),
    };
    state
        .requests
        .lock()
        .unwrap()
        .push((method.to_string(), shown));
    if path == "/followed" {
        *state.followed.lock().unwrap() += 1;
        return (StatusCode::OK, "FOLLOWED").into_response();
    }
    if method == Method::DELETE && path == "/installation/token" {
        state
            .revoked_with
            .lock()
            .unwrap()
            .push(bearer(&headers).unwrap_or_default());
        return StatusCode::NO_CONTENT.into_response();
    }
    if method == Method::POST
        && path.starts_with("/app/installations/")
        && path.ends_with("/access_tokens")
    {
        verify_jwt(&state, &headers);
        state
            .mint_bodies
            .lock()
            .unwrap()
            .push(serde_json::from_slice(&body).unwrap_or(Value::Null));
        return (
            StatusCode::CREATED,
            axum::Json(json!({
                "token": state.token,
                "expires_at": "2099-01-01T00:00:00Z",
                "permissions": state.granted,
                "repository_selection": "selected",
            })),
        )
            .into_response();
    }
    if method == Method::GET && path.starts_with("/app/installations/") {
        verify_jwt(&state, &headers);
        let id: i64 = path
            .rsplit('/')
            .next()
            .and_then(|id| id.parse().ok())
            .unwrap_or(0);
        return axum::Json(json!({
            "id": id,
            "account": {"login": "acme"},
            "permissions": state.installation_permissions,
        }))
        .into_response();
    }
    if method == Method::GET && path.starts_with("/repos/") {
        let presented = bearer(&headers).unwrap_or_default();
        state
            .contents_bearers
            .lock()
            .unwrap()
            .push(presented.clone());
        if presented != state.token {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        if path.contains("/rules/branches/") {
            return match &state.branch_rules {
                BranchRulesReply::Json(body) => axum::Json(body.clone()).into_response(),
                BranchRulesReply::Missing => StatusCode::NOT_FOUND.into_response(),
                BranchRulesReply::Redirect => {
                    let location = format!("{}/followed", state.base.lock().unwrap());
                    (
                        StatusCode::FOUND,
                        [(axum::http::header::LOCATION, location)],
                    )
                        .into_response()
                }
            };
        }
        return match state.contents {
            ContentsReply::File => (
                [(
                    axum::http::header::CONTENT_TYPE,
                    "application/vnd.github.raw",
                )],
                FILE_BODY.to_vec(),
            )
                .into_response(),
            ContentsReply::Huge => (
                [(
                    axum::http::header::CONTENT_TYPE,
                    "application/vnd.github.raw",
                )],
                vec![b'a'; MAX_REPO_FILE_BYTES + 1],
            )
                .into_response(),
            ContentsReply::Redirect => {
                let location = format!("{}/followed", state.base.lock().unwrap());
                (
                    StatusCode::FOUND,
                    [(axum::http::header::LOCATION, location)],
                )
                    .into_response()
            }
            ContentsReply::Directory => {
                axum::Json(json!([{"type": "file", "name": "a.md"}])).into_response()
            }
            ContentsReply::Missing => StatusCode::NOT_FOUND.into_response(),
        };
    }
    StatusCode::NOT_FOUND.into_response()
}

struct MockSpec {
    token: String,
    granted: Value,
    installation_permissions: Value,
    contents: ContentsReply,
    branch_rules: BranchRulesReply,
}

impl Default for MockSpec {
    fn default() -> MockSpec {
        MockSpec {
            token: fixed_token(),
            granted: json!({"contents": "read", "metadata": "read"}),
            installation_permissions: json!({"metadata": "read", "contents": "read"}),
            contents: ContentsReply::File,
            branch_rules: BranchRulesReply::Json(json!([])),
        }
    }
}

async fn mock(spec: MockSpec) -> Mock {
    let state = Arc::new(MockState {
        base: Mutex::new(String::new()),
        token: spec.token,
        granted: spec.granted,
        installation_permissions: spec.installation_permissions,
        contents: spec.contents,
        branch_rules: spec.branch_rules,
        requests: Mutex::new(Vec::new()),
        mint_bodies: Mutex::new(Vec::new()),
        jwt_seen: Mutex::new(0),
        jwt_problems: Mutex::new(Vec::new()),
        contents_bearers: Mutex::new(Vec::new()),
        revoked_with: Mutex::new(Vec::new()),
        followed: Mutex::new(0),
    });
    let app = axum::Router::new()
        .fallback(handle)
        .with_state(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    *state.base.lock().unwrap() = base.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Mock { state, base }
}

// --- logs -------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logs {
    type Writer = Logs;
    fn make_writer(&'a self) -> Logs {
        self.clone()
    }
}

impl Logs {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).to_string()
    }
}

fn capture_logs() -> (Logs, tracing::subscriber::DefaultGuard) {
    let logs = Logs::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(logs.clone())
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();
    let guard = tracing::subscriber::set_default(subscriber);
    (logs, guard)
}

// --- the world ----------------------------------------------------------------------

struct World {
    a: Uuid,
    b: Uuid,
    run_a: Uuid,
}

async fn exec(su: &PgPool, sql: &str) {
    sqlx::query(sql)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

async fn seed(su: &PgPool) -> World {
    for table in [
        "github_gate_job",
        "github_installation_repository",
        "github_channel_subscription",
        "github_app_installation",
        "github_app",
    ] {
        exec(su, &format!("DELETE FROM {table}")).await;
    }
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
    for (workspace, hint) in [(a, "gate-a"), (b, "gate-b")] {
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace)
            .bind(format!("{hint}-{workspace}"))
            .execute(su)
            .await
            .expect("workspace");
    }
    let pem_box =
        seal_github_secret(&rsa_pair().0, MASTER, GithubSecretSlot::Pem).expect("seal pem");
    let hook_box = seal_github_secret("hook-secret-6853", MASTER, GithubSecretSlot::WebhookSecret)
        .expect("seal hook");
    sqlx::query(
        "INSERT INTO github_app (app_id, slug, client_id, owner_login, owner_type, pem_ciphertext, \
           webhook_secret_ciphertext, source) VALUES ($1, 'oort-gate', 'Iv1.gate', 'acme', 'Organization', $2, $3, 'paste')",
    )
    .bind(APP_ID)
    .bind(pem_box)
    .bind(hook_box)
    .execute(su)
    .await
    .expect("github_app");
    // 501 → A · 502 → B · 503 unlinked · 504 → A but suspended · 505 → A but removed.
    for (id, workspace, suspended, removed) in [
        (501_i64, Some(a), false, false),
        (502, Some(b), false, false),
        (503, None, false, false),
        (504, Some(a), true, false),
        (505, Some(a), false, true),
    ] {
        sqlx::query(
            "INSERT INTO github_app_installation (installation_id, account_login, account_type, \
               repository_selection, workspace_id, linked_at, suspended_at, removed_at) \
             VALUES ($1, $2, 'Organization', 'selected', $3, \
                     CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END, \
                     CASE WHEN $4 THEN now() ELSE NULL END, \
                     CASE WHEN $5 THEN now() ELSE NULL END)",
        )
        .bind(id)
        .bind(format!("acct-{id}"))
        .bind(workspace)
        .bind(suspended)
        .bind(removed)
        .execute(su)
        .await
        .expect("installation");
    }
    for (installation, repo_id, name) in [
        (501_i64, 9001_i64, "acme/widgets"),
        (502, 9002, "other/secret"),
        (503, 9003, "loose/repo"),
        (504, 9004, "acme/paused"),
        (505, 9005, "acme/gone"),
    ] {
        sqlx::query(
            "INSERT INTO github_installation_repository (installation_id, repo_id, full_name, private) \
             VALUES ($1, $2, $3, true)",
        )
        .bind(installation)
        .bind(repo_id)
        .bind(name)
        .execute(su)
        .await
        .expect("repository");
    }
    // One agent run in A, so an audit line can name it.
    let (agent, channel, run) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(a)
    .bind(format!("gate-agent-{}", &agent.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel)
        .bind(a)
        .bind(format!("gate-{}", &channel.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(run)
    .bind(a)
    .bind(agent)
    .bind(channel)
    .execute(su)
    .await
    .expect("agent run");
    World { a, b, run_a: run }
}

fn loopback() -> EgressPolicy {
    EgressPolicy {
        allow_local: true,
        local_hosts: Vec::new(),
        operator_hosts: Vec::new(),
    }
}

async fn gate(mock: &Mock, master: Option<&str>, read_on: bool) -> GithubGate {
    GithubGate::for_mock_github(
        momo_worker_pool().await,
        GithubGateConfig::new(master.map(str::to_string), read_on),
        &mock.base,
        loopback(),
        Arc::new(SystemLookup),
    )
}

fn read(repository: &str, path: &str, git_ref: Option<&str>) -> GateJob {
    GateJob::RepoRead(RepoReadInput {
        repository: repository.to_string(),
        path: path.to_string(),
        git_ref: git_ref.map(str::to_string),
    })
}

async fn audit_rows(su: &PgPool, workspace: Uuid) -> Vec<(String, Option<Uuid>, Value)> {
    sqlx::query(
        "SELECT action, run_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action LIKE 'github.gate.%' ORDER BY created_at, id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("audit rows")
    .iter()
    .map(|row| (row.get("action"), row.get("run_id"), row.get("detail")))
    .collect()
}

/// Every stored text that could carry a secret: the audit log, the GitHub tables (rendered).
async fn stored_text(su: &PgPool) -> String {
    let mut all = String::new();
    for sql in [
        "SELECT coalesce(string_agg(action || ' ' || detail::text, E'\n'), '') FROM audit_log",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_app_installation t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_installation_repository t",
        "SELECT coalesce(string_agg(t::text, E'\n'), '') FROM github_gate_job t",
    ] {
        let text: String = sqlx::query_scalar(sql).fetch_one(su).await.expect(sql);
        all.push_str(&text);
        all.push('\n');
    }
    all
}

fn assert_no_secret(place: &str, text: &str, token: &str) {
    for (what, marker) in [
        ("token", token.to_string()),
        ("token tail", token[token.len() - 24..].to_string()),
        ("pem", pem_marker()),
        ("master key", MASTER.to_string()),
    ] {
        assert!(!text.contains(&marker), "{place} carries the {what}");
    }
}

// --- the tests ----------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_read_mints_one_narrowed_token_reads_and_revokes_it() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for token in [fixed_token(), variable_token()] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            token: token.clone(),
            ..MockSpec::default()
        })
        .await;
        let gate = gate(&mock, Some(MASTER), true).await;
        let (logs, _guard) = capture_logs();
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: Some(world.run_a),
        };
        let answer = gate
            .run(
                &caller,
                read("acme/widgets", "docs/../README.md", Some("main")),
            )
            .await
            .expect("the read");
        let GateAnswer::File(file) = &answer else {
            panic!("a file answer: {answer:?}");
        };
        assert_eq!(file.bytes, FILE_BODY);
        assert_eq!(file.repository, "acme/widgets");

        // Exactly mint → read → revoke, on the fixed endpoints.
        assert_eq!(
            mock.requests(),
            vec![
                (
                    "POST".to_string(),
                    "/app/installations/501/access_tokens".to_string()
                ),
                (
                    "GET".to_string(),
                    "/repos/acme/widgets/contents/README.md?ref=main".to_string()
                ),
                ("DELETE".to_string(), "/installation/token".to_string()),
            ]
        );
        // One repository, contents: read — nothing wider.
        assert_eq!(
            mock.mint_bodies(),
            vec![json!({"repository_ids": [9001], "permissions": {"contents": "read"}})]
        );
        assert_eq!(*mock.state.jwt_seen.lock().unwrap(), 1);
        assert!(
            mock.state.jwt_problems.lock().unwrap().is_empty(),
            "{:?}",
            mock.state.jwt_problems.lock().unwrap()
        );
        assert_eq!(
            *mock.state.contents_bearers.lock().unwrap(),
            vec![token.clone()]
        );
        // The very token that read is revoked, once.
        assert_eq!(mock.revoked_with(), vec![token.clone()]);

        // One audit line: the run, the repository, the job, the outcome — no path, no content.
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        let (action, run_id, detail) = &rows[0];
        assert_eq!(action, "github.gate.repo_read");
        assert_eq!(*run_id, Some(world.run_a));
        assert_eq!(detail["outcome"], "ok");
        assert_eq!(detail["repo_id"], 9001);
        assert_eq!(detail["repository"], "acme/widgets");
        assert_eq!(detail["installation_id"], 501);
        assert_eq!(detail["bytes"], FILE_BODY.len());
        let rendered = detail.to_string();
        assert!(
            !rendered.contains("README"),
            "the audit line names the path: {rendered}"
        );
        assert!(
            !rendered.contains("FILE-BODY-MARKER"),
            "the audit line carries content"
        );

        assert_no_secret("the stored rows", &stored_text(&su).await, &token);
        assert_no_secret("the logs", &logs.text(), &token);
        assert_no_secret("the answer", &format!("{answer:?}"), &token);
        assert!(!logs.text().contains("README"), "a log line names the path");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_read_door_is_shut_by_default_and_calls_nothing() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    // The switch's own default: an unset variable is off.
    assert!(!GithubGateConfig::new(Some(MASTER.into()), false).repo_read_enabled());
    let shut = gate(&mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        shut.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Off)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
    let rows = audit_rows(&su, world.a).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].2["outcome"], "github_gate_off");
    // Positive control: the same read with the switch on reaches GitHub.
    let open = gate(&mock, Some(MASTER), true).await;
    assert!(open
        .run(&caller, read("acme/widgets", "README.md", None))
        .await
        .is_ok());
    assert_eq!(mock.requests().len(), 3);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn another_workspaces_unlinked_suspended_or_unknown_repository_is_one_code_and_no_call() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for repository in ["other/secret", "loose/repo", "acme/paused", "nobody/there"] {
        assert_eq!(
            gate.run(&caller, read(repository, "README.md", None))
                .await
                .err(),
            Some(GateRefusal::NotPermitted),
            "{repository}"
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
    // B reads its own; A's repository is B's miss.
    let caller_b = GateCaller {
        workspace_id: world.b,
        run_id: None,
    };
    assert_eq!(
        gate.run(&caller_b, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::NotPermitted)
    );
    assert!(mock.requests().is_empty());
    assert!(gate
        .run(&caller_b, read("other/secret", "README.md", None))
        .await
        .is_ok());
    assert_eq!(
        mock.mint_bodies(),
        vec![json!({"repository_ids": [9002], "permissions": {"contents": "read"}})]
    );
    assert_eq!(audit_rows(&su, world.a).await.len(), 4);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_path_or_ref_that_leaves_the_repository_is_refused_before_any_call() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for path in [
        "../x",
        "/etc/passwd",
        "a/../../x",
        "a\\b",
        "",
        ".",
        "a\u{0}b",
    ] {
        assert_eq!(
            gate.run(&caller, read("acme/widgets", path, None))
                .await
                .err(),
            Some(GateRefusal::InvalidInput),
            "{path:?}"
        );
    }
    for git_ref in ["a..b", "-x", "a b", "x?y"] {
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", Some(git_ref)))
                .await
                .err(),
            Some(GateRefusal::InvalidInput),
            "{git_ref:?}"
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn every_failed_read_after_a_mint_still_revokes_and_no_redirect_is_followed() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for (reply, expected) in [
        (ContentsReply::Huge, GateRefusal::TooLarge),
        (ContentsReply::Redirect, GateRefusal::Upstream),
        (ContentsReply::Directory, GateRefusal::NotFound),
        (ContentsReply::Missing, GateRefusal::NotFound),
    ] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            contents: reply,
            ..MockSpec::default()
        })
        .await;
        let gate = gate(&mock, Some(MASTER), true).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", None))
                .await
                .err(),
            Some(expected)
        );
        assert_eq!(mock.mint_bodies().len(), 1);
        assert_eq!(mock.revoked_with(), vec![fixed_token()], "{expected:?}");
        assert_eq!(
            *mock.state.followed.lock().unwrap(),
            0,
            "a redirect was followed"
        );
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].2["outcome"], expected.code());
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_grant_wider_than_asked_is_revoked_and_refused() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec {
        granted: json!({"contents": "write", "metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), true).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        gate.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Upstream)
    );
    assert!(
        mock.state.contents_bearers.lock().unwrap().is_empty(),
        "read with a wider token"
    );
    assert_eq!(mock.revoked_with(), vec![fixed_token()]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_permission_check_uses_the_app_jwt_only_and_writes_no_grant() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    for (permissions, writes) in [
        (
            json!({"metadata": "read", "issues": "read", "checks": "read", "contents": "write", "pull_requests": "write"}),
            true,
        ),
        (
            json!({"metadata": "read", "contents": "read", "pull_requests": "read"}),
            false,
        ),
    ] {
        let world = seed(&su).await;
        let before: (bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT write_permissions_accepted, updated_at FROM github_app_installation WHERE installation_id = 501",
        )
        .fetch_one(&su)
        .await
        .unwrap();
        let mock = mock(MockSpec {
            installation_permissions: permissions.clone(),
            ..MockSpec::default()
        })
        .await;
        // The read switch does not gate the check.
        let gate = gate(&mock, Some(MASTER), false).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        let answer = gate
            .run(
                &caller,
                GateJob::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .expect("the check");
        let GateAnswer::Permissions(grant) = answer else {
            panic!("a permissions answer");
        };
        assert_eq!(grant.installation_id, 501);
        assert_eq!(grant.writes_accepted, writes, "{permissions}");
        assert_eq!(grant.contents.as_deref(), permissions["contents"].as_str());
        // App JWT only: one GET, no token minted, none revoked.
        assert_eq!(
            mock.requests(),
            vec![("GET".to_string(), "/app/installations/501".to_string())]
        );
        assert!(mock.mint_bodies().is_empty());
        assert!(mock.revoked_with().is_empty());
        assert!(mock.state.jwt_problems.lock().unwrap().is_empty());
        // Nothing written to the stored grant.
        let after: (bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT write_permissions_accepted, updated_at FROM github_app_installation WHERE installation_id = 501",
        )
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(before, after);
        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "github.gate.installation_permissions");
        assert_eq!(rows[0].2["outcome"], "ok");

        // Another workspace's, an unlinked, a suspended and an unknown installation: one code, no call.
        for id in [502_i64, 503, 504, 999] {
            assert_eq!(
                gate.run(
                    &caller,
                    GateJob::InstallationPermissions {
                        installation_id: id
                    }
                )
                .await
                .err(),
                Some(GateRefusal::NotPermitted),
                "{id}"
            );
        }
        assert_eq!(mock.requests().len(), 1);
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn without_the_key_or_with_a_wrong_key_nothing_is_called() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for master in [None, Some("another-master-key")] {
        let gate = gate(&mock, master, true).await;
        assert_eq!(
            gate.run(&caller, read("acme/widgets", "README.md", None))
                .await
                .err(),
            Some(GateRefusal::NotConfigured)
        );
        assert_eq!(
            gate.run(
                &caller,
                GateJob::InstallationPermissions {
                    installation_id: 501
                }
            )
            .await
            .err(),
            Some(GateRefusal::NotConfigured)
        );
    }
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn the_default_egress_policy_refuses_a_loopback_github() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = GithubGate::for_mock_github(
        momo_worker_pool().await,
        GithubGateConfig::new(Some(MASTER.into()), true),
        &mock.base,
        EgressPolicy::default(),
        Arc::new(SystemLookup),
    );
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    assert_eq!(
        gate.run(
            &caller,
            GateJob::InstallationPermissions {
                installation_id: 501
            }
        )
        .await
        .err(),
        Some(GateRefusal::Unavailable)
    );
    assert_eq!(
        gate.run(&caller, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn a_call_whose_audit_line_cannot_be_written_is_refused() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let _world = seed(&su).await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), false).await;
    // A workspace that does not exist: the audit row's foreign key refuses it.
    let ghost = GateCaller {
        workspace_id: Uuid::new_v4(),
        run_id: None,
    };
    assert_eq!(
        gate.run(&ghost, read("acme/widgets", "README.md", None))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
}

fn rules_job(repository: &str, branch: &str) -> GateJob {
    GateJob::BranchRules(BranchRulesInput {
        repository: repository.to_string(),
        branch: branch.to_string(),
    })
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn branch_rules_mints_metadata_read_token_returns_closed_summary_and_revokes() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    const BYPASS_MARKER: &str = "BYPASS-MARKER-7676";
    const RAW_MARKER: &str = "RAW-RULE-MARKER-7676";
    for token in [fixed_token(), variable_token()] {
        let world = seed(&su).await;
        let mock = mock(MockSpec {
            token: token.clone(),
            granted: json!({"metadata": "read"}),
            branch_rules: BranchRulesReply::Json(json!([
                {
                    "type": "pull_request",
                    "bypass_actors": [{"actor_id": 11, "note": BYPASS_MARKER}],
                    "parameters": {
                        "required_approving_review_count": 2,
                        "raw_note": RAW_MARKER
                    }
                }
            ])),
            ..MockSpec::default()
        })
        .await;
        // Branch rules check works even with the repo-read switch off.
        let gate = gate(&mock, Some(MASTER), false).await;
        let (logs, _guard) = capture_logs();
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: Some(world.run_a),
        };
        let answer = gate
            .run(&caller, rules_job("acme/widgets", "main"))
            .await
            .expect("branch rules");
        let GateAnswer::BranchRules(summary) = &answer else {
            panic!("branch rules answer: {answer:?}");
        };
        assert_eq!(
            *summary,
            BranchRulesSummary {
                pull_request_required: true,
                required_approving_review_count: 2,
                no_rules: false,
            }
        );
        assert_eq!(
            mock.requests(),
            vec![
                (
                    "POST".to_string(),
                    "/app/installations/501/access_tokens".to_string()
                ),
                (
                    "GET".to_string(),
                    "/repos/acme/widgets/rules/branches/main".to_string()
                ),
                ("DELETE".to_string(), "/installation/token".to_string()),
            ]
        );
        assert_eq!(
            mock.mint_bodies(),
            vec![json!({"repository_ids": [9001], "permissions": {"metadata": "read"}})]
        );
        assert_eq!(mock.revoked_with(), vec![token.clone()]);
        assert!(mock.state.jwt_problems.lock().unwrap().is_empty());

        let rows = audit_rows(&su, world.a).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "github.gate.branch_rules");
        assert_eq!(rows[0].2["outcome"], "ok");
        assert_eq!(rows[0].2["repo_id"], 9001);

        let stored = stored_text(&su).await;
        let log_text = logs.text();
        let answer_text = format!("{answer:?}");
        for (place, text) in [
            ("stored", stored.as_str()),
            ("logs", log_text.as_str()),
            ("answer", answer_text.as_str()),
        ] {
            assert_no_secret(place, text, &token);
            assert!(!text.contains(BYPASS_MARKER), "{place} carries bypass list");
            assert!(!text.contains(RAW_MARKER), "{place} carries raw rule text");
        }
    }

    // Empty rules array -> no_rules = true, pull_request_required = false, count = 0.
    let world = seed(&su).await;
    let empty_mock = mock(MockSpec {
        granted: json!({"metadata": "read"}),
        branch_rules: BranchRulesReply::Json(json!([])),
        ..MockSpec::default()
    })
    .await;
    let empty_gate = gate(&empty_mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    let GateAnswer::BranchRules(empty_summary) = empty_gate
        .run(&caller, rules_job("acme/widgets", "main"))
        .await
        .expect("empty rules")
    else {
        panic!("branch rules answer");
    };
    assert_eq!(
        empty_summary,
        BranchRulesSummary {
            pull_request_required: false,
            required_approving_review_count: 0,
            no_rules: true,
        }
    );

    // Negative controls: wider grant, 404, redirect all revoke and refuse cleanly.
    for (spec, expected, expected_calls) in [
        (
            MockSpec {
                granted: json!({"contents": "read", "metadata": "read"}),
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            0usize,
        ),
        (
            MockSpec {
                granted: json!({"metadata": "read"}),
                branch_rules: BranchRulesReply::Missing,
                ..MockSpec::default()
            },
            GateRefusal::NotFound,
            1usize,
        ),
        (
            MockSpec {
                granted: json!({"metadata": "read"}),
                branch_rules: BranchRulesReply::Redirect,
                ..MockSpec::default()
            },
            GateRefusal::Upstream,
            1usize,
        ),
    ] {
        let world = seed(&su).await;
        let m = mock(spec).await;
        let g = gate(&m, Some(MASTER), false).await;
        let caller = GateCaller {
            workspace_id: world.a,
            run_id: None,
        };
        assert_eq!(
            g.run(&caller, rules_job("acme/widgets", "main"))
                .await
                .err(),
            Some(expected)
        );
        assert_eq!(m.revoked_with(), vec![fixed_token()]);
        assert_eq!(*m.state.followed.lock().unwrap(), 0);
        assert_eq!(
            m.state.contents_bearers.lock().unwrap().len(),
            expected_calls
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn branch_rules_refuses_foreign_unlinked_suspended_removed_and_audit_failure() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let mock = mock(MockSpec {
        granted: json!({"metadata": "read"}),
        ..MockSpec::default()
    })
    .await;
    let gate = gate(&mock, Some(MASTER), false).await;
    let caller = GateCaller {
        workspace_id: world.a,
        run_id: None,
    };
    for repo in [
        "other/secret",
        "loose/repo",
        "acme/paused",
        "acme/gone",
        "nobody/there",
    ] {
        assert_eq!(
            gate.run(&caller, rules_job(repo, "main")).await.err(),
            Some(GateRefusal::NotPermitted),
            "{repo}"
        );
    }
    assert_eq!(
        gate.run(&caller, rules_job("acme/widgets", "main?x=1"))
            .await
            .err(),
        Some(GateRefusal::InvalidInput)
    );
    assert!(mock.requests().is_empty(), "{:?}", mock.requests());

    let ghost = GateCaller {
        workspace_id: Uuid::new_v4(),
        run_id: None,
    };
    assert_eq!(
        gate.run(&ghost, rules_job("acme/widgets", "main"))
            .await
            .err(),
        Some(GateRefusal::Unavailable)
    );
    assert!(mock.requests().is_empty());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn delegated_jobs_enforce_rls_single_claim_under_concurrency_and_closed_results() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool_with_max(4).await;
    let token = variable_token();
    const BYPASS_MARKER: &str = "DELEGATED-BYPASS-7676";
    let mock = mock(MockSpec {
        token: token.clone(),
        granted: json!({"metadata": "read"}),
        installation_permissions: json!({
            "metadata": "read",
            "issues": "read",
            "checks": "read",
            "contents": "write",
            "pull_requests": "write"
        }),
        branch_rules: BranchRulesReply::Json(json!([
            {
                "type": "pull_request",
                "bypass_actors": [{"actor_id": 5, "note": BYPASS_MARKER}],
                "parameters": {"required_approving_review_count": 1}
            }
        ])),
        ..MockSpec::default()
    })
    .await;

    // 1. API (momo_app under with_tenant_tx) enqueues an installation permissions check.
    let perm_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .expect("enqueue permissions job");

    // Cross-tenant RLS checks as momo_app: B sees 0 rows and cannot insert for A.
    let seen_by_b = with_tenant_tx(&app_pool, world.b, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, perm_id).await })
    })
    .await
    .expect("tenant B select");
    assert!(seen_by_b.is_none(), "foreign workspace must read 0 rows");
    let cross_insert = with_tenant_tx(&app_pool, world.b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_gate_job (workspace_id, job_kind, installation_id) \
                 VALUES ($1, 'installation_permissions', 501)",
            )
            .bind(world.a)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(cross_insert.is_err(), "foreign workspace INSERT must fail");

    // momo_app cannot UPDATE or DELETE github_gate_job, nor INSERT a pre-succeeded row.
    let app_update = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query("UPDATE github_gate_job SET state = 'failed' WHERE id = $1")
                .bind(perm_id)
                .execute(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(app_update.is_err(), "momo_app UPDATE must be refused");
    let app_forged = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO github_gate_job (workspace_id, job_kind, installation_id, state, outcome_code, answer, completed_at) \
                 VALUES ($1, 'installation_permissions', 501, 'succeeded', 'ok', '{\"installation_id\":501,\"writes_accepted\":true}'::jsonb, now())",
            )
            .bind(world.a)
            .execute(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await;
    assert!(app_forged.is_err(), "momo_app cannot insert succeeded row");

    // 2. Two concurrent worker connections race to claim the single queued job -> 0 duplicates.
    let mut c1 = worker_pool.acquire().await.unwrap();
    let mut c2 = worker_pool.acquire().await.unwrap();
    let (r1, r2) = tokio::join!(
        claim_github_gate_job(&mut c1, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS),
        claim_github_gate_job(&mut c2, DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS),
    );
    let claimed = [r1.unwrap(), r2.unwrap()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    assert_eq!(claimed.len(), 1, "exactly one worker claims the row");
    assert_eq!(claimed[0].id, perm_id);
    // Reset to queued so GithubGate::process_one_delegated_job drives the full end-to-end flow.
    sqlx::query("DELETE FROM github_gate_job WHERE id = $1")
        .bind(perm_id)
        .execute(&su)
        .await
        .unwrap();

    // 3. Full API enqueue -> worker lease + gate + complete -> API read for both job kinds + refusal.
    let perm_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 501,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();
    let rules_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::BranchRules {
                    repository: "acme/widgets".into(),
                    branch: "main".into(),
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();
    let foreign_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::InstallationPermissions {
                    installation_id: 502,
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();

    let gate = gate(&mock, Some(MASTER), false).await;
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());
    assert!(!gate
        .process_one_delegated_job(DEFAULT_GITHUB_GATE_JOB_LEASE_SECONDS)
        .await
        .unwrap());

    let perm_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, perm_id).await })
    })
    .await
    .unwrap()
    .expect("perm row");
    assert_eq!(perm_row.state, GithubGateJobState::Succeeded);
    assert_eq!(perm_row.outcome_code, Some(GithubGateOutcomeCode::Ok));
    match perm_row.answer {
        Some(GithubGateJobAnswer::InstallationPermissions(grant)) => {
            assert_eq!(grant.installation_id, 501);
            assert!(grant.writes_accepted);
        }
        other => panic!("expected permissions answer, got {other:?}"),
    }

    let rules_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, rules_id).await })
    })
    .await
    .unwrap()
    .expect("rules row");
    assert_eq!(rules_row.state, GithubGateJobState::Succeeded);
    assert_eq!(rules_row.outcome_code, Some(GithubGateOutcomeCode::Ok));
    assert_eq!(
        rules_row.answer,
        Some(GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }))
    );

    let foreign_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, foreign_id).await })
    })
    .await
    .unwrap()
    .expect("foreign row");
    assert_eq!(foreign_row.state, GithubGateJobState::Failed);
    assert_eq!(
        foreign_row.outcome_code,
        Some(GithubGateOutcomeCode::NotPermitted)
    );
    assert!(foreign_row.answer.is_none());

    // No secret, no bypass list, no raw response anywhere in DB.
    let stored = stored_text(&su).await;
    assert_no_secret("stored", &stored, &token);
    assert!(!stored.contains(BYPASS_MARKER));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL (DATABASE_URL) and openssl"]
async fn delegated_job_lease_loss_writes_zero_rows_and_expired_lease_closes_failed() {
    let _lock = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let world = seed(&su).await;
    let app_pool = momo_app_pool().await;
    let worker_pool = momo_worker_pool().await;
    let mock = mock(MockSpec::default()).await;
    let gate = gate(&mock, Some(MASTER), false).await;

    let job_id = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move {
            enqueue_github_gate_job(
                conn,
                world.a,
                &GithubGateJobInput::BranchRules {
                    repository: "acme/widgets".into(),
                    branch: "main".into(),
                },
            )
            .await
            .map_err(|_| momo_db::DbError::Sqlx(sqlx::Error::RowNotFound))
        })
    })
    .await
    .unwrap();

    let mut wconn = worker_pool.acquire().await.unwrap();
    let leased = claim_github_gate_job(&mut wconn, 30)
        .await
        .unwrap()
        .expect("claimed");
    assert_eq!(leased.id, job_id);

    // Wrong lease token writes 0 rows.
    let wrong = complete_github_gate_job_success(
        &mut wconn,
        world.a,
        job_id,
        Uuid::new_v4(),
        &GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }),
    )
    .await
    .unwrap();
    assert!(!wrong, "mismatched lease_token must update 0 rows");

    // Simulate lease expiry: stale worker completion writes 0 rows.
    sqlx::query(
        "UPDATE github_gate_job SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(job_id)
    .execute(&su)
    .await
    .unwrap();
    let late = complete_github_gate_job_success(
        &mut wconn,
        world.a,
        job_id,
        leased.lease_token,
        &GithubGateJobAnswer::BranchRules(BranchRulesSummary {
            pull_request_required: true,
            required_approving_review_count: 1,
            no_rules: false,
        }),
    )
    .await
    .unwrap();
    assert!(!late, "expired lease must update 0 rows");

    // Expiry sweep closes the row with github_lease_expired.
    assert_eq!(gate.expire_stale_delegated_jobs().await.unwrap(), 1);
    let expired_row = with_tenant_tx(&app_pool, world.a, move |conn| {
        Box::pin(async move { read_github_gate_job(conn, world.a, job_id).await })
    })
    .await
    .unwrap()
    .expect("expired row");
    assert_eq!(expired_row.state, GithubGateJobState::Failed);
    assert_eq!(
        expired_row.outcome_code,
        Some(GithubGateOutcomeCode::LeaseExpired)
    );
    assert!(expired_row.answer.is_none());

    // Post-expiry completion attempt also updates 0 rows.
    let late_fail = complete_github_gate_job_failure(
        &mut wconn,
        world.a,
        job_id,
        leased.lease_token,
        GithubGateOutcomeCode::Upstream,
    )
    .await
    .unwrap();
    assert!(!late_fail, "terminal job must update 0 rows");

    // Retention purge keeps fresh completed rows (7-day window) and deletes rows past cutoff.
    assert_eq!(
        gate.purge_completed_delegated_jobs(GITHUB_GATE_JOB_RETENTION_DAYS, 100)
            .await
            .unwrap(),
        0
    );
    let future_cutoff = chrono::Utc::now() + chrono::Duration::seconds(60);
    assert_eq!(
        purge_completed_github_gate_jobs_before(&mut wconn, future_cutoff, 100)
            .await
            .unwrap(),
        1
    );
}
